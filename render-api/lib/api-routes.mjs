import express from "express";
import rateLimit from "express-rate-limit";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  hasDb,
  isAppAdmin,
  query,
  resolveOrSyncShayar,
  withTransaction,
} from "./db.mjs";
import { optionalAuth, requireAuth } from "./auth-jwt.mjs";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOM_CODE_RE = /^[2-9A-HJKMNP-Z]{6}$/;

const FEED_ROW_SELECT = `
  SELECT
    p.id,
    CASE WHEN p.is_gumnaam THEN 'EK-GUMNAAM' ELSE p.shayar_uid END AS shayar_uid,
    CASE WHEN p.is_gumnaam THEN 'Gumnaam_Shayar'
         ELSE COALESCE(s.takhallus, 'Gumnaam_Shayar') END AS takhallus,
    p.hinglish_text,
    p.hindi_text,
    p.urdu_text,
    p.english_translation,
    p.mood_tag,
    p.format_type,
    p.seed_words,
    p.is_gumnaam,
    COALESCE(st.daad_count, p.daad_count, 0)::int AS daad_count,
    p.created_at,
    COALESCE($1::text IS NOT NULL AND p.shayar_uid = $1::text, false) AS is_owner,
    p.is_featured,
    p.priority,
    COALESCE(cm.items, '[]'::jsonb) AS recent_comments
  FROM public.poems p
  LEFT JOIN public.public_shayars s ON s.shayar_uid = p.shayar_uid
  LEFT JOIN public.poem_stats st ON st.poem_id = p.id
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(x ORDER BY x.created_at DESC) AS items
    FROM (
      SELECT c.id, c.comment_text, c.created_at, cs.takhallus
      FROM public.comments c
      LEFT JOIN public.public_shayars cs ON cs.shayar_uid = c.shayar_uid
      WHERE c.poem_id = p.id
      ORDER BY c.created_at DESC
      LIMIT 3
    ) x
  ) cm ON true
`;

function dbUnavailable(res) {
  return res.status(503).json({ error: "Database connection is not configured." });
}

function cleanTextLines(arr) {
  if (!Array.isArray(arr)) return "";
  return arr.map((x) => String(x).trim()).filter(Boolean).join("\n");
}

function isUniqueViolation(err) {
  return err?.code === "23505";
}

function decodeCursor(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const pad = raw.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((raw.length + 3) % 4);
    const parsed = JSON.parse(Buffer.from(pad, "base64").toString("utf8"));
    if (typeof parsed?.createdAt === "string" && typeof parsed?.id === "string" && UUID_RE.test(parsed.id)) {
      return { createdAt: parsed.createdAt, id: parsed.id };
    }
  } catch {
    // ignore invalid cursors
  }
  return null;
}

function encodeCursor(createdAt, id) {
  return Buffer.from(JSON.stringify({ createdAt, id }), "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

// ------------------------------------------------------------------
// Short-lived in-memory public feed cache (protects Neon under bursts)
// ------------------------------------------------------------------
const FEED_CACHE_TTL_MS = 12_000;
const feedCache = new Map();

export function invalidateFeedCache() {
  feedCache.clear();
}

export function createApiRouter({ clientKey }) {
  const router = express.Router();

  const writeLimiter = rateLimit({
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: clientKey,
    validate: false,
    windowMs: 10 * 60 * 1000,
    max: 60,
    message: { error: "Too many write requests. Please slow down briefly." },
  });

  const requireDb = (_req, res, next) => {
    if (!hasDb()) return dbUnavailable(res);
    return next();
  };

  async function requireAdmin(req, res, next) {
    if (!req.authUser) return res.status(401).json({ error: "Authentication required." });
    const allowed = await isAppAdmin(req.authUser.userId);
    if (!allowed) {
      return res.status(403).json({
        error: "This account is signed in but does not have the editor role.",
      });
    }
    req.shayar = await resolveOrSyncShayar(req.authUser);
    return next();
  }

  // ----------------------------------------------------------------
  // 1. PROFILE & ACCOUNT SYNC (Email/OTP + Google OAuth)
  // ----------------------------------------------------------------
  const SyncSchema = z.object({
    penName: z.string().trim().min(2).max(40).optional(),
    poetId: z.string().trim().min(3).max(24).optional(),
    fullName: z.string().trim().max(120).optional(),
    phone: z.string().trim().max(30).optional(),
    vibeCategory: z.string().trim().max(60).optional(),
    takhallusMeaning: z.string().trim().max(150).optional(),
  });

  router.post("/me/sync", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const parsed = SyncSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid profile payload." });
    }
    try {
      const profile = await resolveOrSyncShayar(req.authUser, parsed.data);
      return res.json({ profile });
    } catch (err) {
      console.error("[API] /me/sync failed:", err);
      return res.status(500).json({ error: "Could not sync poet profile." });
    }
  });

  router.get("/me/profile", requireDb, requireAuth, async (req, res) => {
    try {
      const profile = await resolveOrSyncShayar(req.authUser);
      return res.json({ profile });
    } catch (err) {
      console.error("[API] /me/profile failed:", err);
      return res.status(500).json({ error: "Could not load poet profile." });
    }
  });

  router.patch("/me/takhallus", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const schema = z.object({
      takhallus: z.string().trim().min(2).max(40),
      meaning: z.string().trim().max(150).optional().nullable(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Pen name must be between 2 and 40 characters." });
    }
    const clean = parsed.data.takhallus.replace(/^@+/, "").trim();
    if (clean.length < 2) {
      return res.status(400).json({ error: "Pen name must be at least 2 characters." });
    }

    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const { rowCount } = await query(
        `UPDATE public.public_shayars
            SET takhallus = $1,
                takhallus_meaning = COALESCE($2, takhallus_meaning),
                updated_at = now()
          WHERE auth_user_id = $3`,
        [clean, parsed.data.meaning ? parsed.data.meaning.trim() : null, req.authUser.userId],
      );
      if (rowCount === 0) return res.status(404).json({ error: "Poet profile not found." });
      invalidateFeedCache();
      return res.json({ ok: true, penName: clean, poetId: shayar.poetId });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return res.status(409).json({
          error: `The pen name "${clean}" is already claimed by another poet.`,
        });
      }
      console.error("[API] /me/takhallus failed:", err);
      return res.status(500).json({ error: "Could not update pen name." });
    }
  });

  router.get("/me/interactions", requireDb, requireAuth, async (req, res) => {
    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const [likes, marks, mine] = await Promise.all([
        query(`SELECT poem_id FROM public.poem_likes WHERE shayar_uid = $1`, [shayar.poetId]),
        query(`SELECT poem_id FROM public.bookmarks WHERE shayar_uid = $1`, [shayar.poetId]),
        query(`SELECT count(*)::int AS cnt FROM public.poems WHERE shayar_uid = $1`, [shayar.poetId]),
      ]);
      return res.json({
        liked: likes.rows.map((r) => r.poem_id),
        saved: marks.rows.map((r) => r.poem_id),
        myPoemCount: mine.rows[0]?.cnt ?? 0,
      });
    } catch (err) {
      console.error("[API] /me/interactions failed:", err);
      return res.status(500).json({ error: "Could not load user interactions." });
    }
  });

  router.get("/me/poems", requireDb, requireAuth, async (req, res) => {
    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const { rows } = await query(
        `${FEED_ROW_SELECT}
         WHERE p.shayar_uid = $1
         ORDER BY p.created_at DESC
         LIMIT 100`,
        [shayar.poetId],
      );
      return res.json({ poems: rows, poetId: shayar.poetId, penName: shayar.penName });
    } catch (err) {
      console.error("[API] /me/poems failed:", err);
      return res.status(500).json({ error: "Could not load your poems." });
    }
  });

  router.get("/me/bookmarks", requireDb, requireAuth, async (req, res) => {
    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const { rows } = await query(
        `SELECT f.*
         FROM public.bookmarks b
         JOIN (
           ${FEED_ROW_SELECT}
         ) f ON f.id = b.poem_id
         WHERE b.shayar_uid = $1
         ORDER BY b.created_at DESC
         LIMIT 100`,
        [shayar.poetId],
      );
      return res.json({ poems: rows });
    } catch (err) {
      console.error("[API] /me/bookmarks failed:", err);
      return res.status(500).json({ error: "Could not load bookmarks." });
    }
  });

  router.delete("/me", requireDb, requireAuth, writeLimiter, async (req, res) => {
    try {
      await withTransaction(async (client) => {
        await client.query(`DELETE FROM public.private_user_vault WHERE auth_user_id = $1`, [
          req.authUser.userId,
        ]);
        await client.query(`DELETE FROM public.public_shayars WHERE auth_user_id = $1`, [
          req.authUser.userId,
        ]);
        await client.query(`DELETE FROM public.app_admins WHERE auth_user_id = $1`, [
          req.authUser.userId,
        ]);
        await client.query(`DELETE FROM neon_auth."user" WHERE id = $1`, [req.authUser.userId]);
      });
      invalidateFeedCache();
      return res.json({ ok: true });
    } catch (err) {
      console.error("[API] DELETE /me failed:", err);
      return res.status(500).json({ error: "Account erasure failed." });
    }
  });

  // ----------------------------------------------------------------
  // 2. FEED & POEMS CRUD
  // ----------------------------------------------------------------
  router.get("/feed", requireDb, optionalAuth, async (req, res) => {
    const mood = typeof req.query.mood === "string" && req.query.mood.trim() ? req.query.mood.trim() : null;
    const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20) || 20));
    const cursor = decodeCursor(typeof req.query.cursor === "string" ? req.query.cursor : "");

    let viewerUid = null;
    if (req.authUser) {
      const shayar = await resolveOrSyncShayar(req.authUser).catch(() => null);
      viewerUid = shayar?.poetId || null;
    }

    const cacheKey = !viewerUid ? `${mood || "all"}|${req.query.cursor || ""}|${limit}` : null;
    if (cacheKey) {
      const cached = feedCache.get(cacheKey);
      if (cached && Date.now() - cached.at < FEED_CACHE_TTL_MS) {
        res.setHeader("X-Cache", "HIT");
        return res.json(cached.body);
      }
    }

    try {
      const params = [viewerUid, mood, limit + 1];
      let whereExtra = "";
      if (cursor) {
        params.push(cursor.createdAt, cursor.id);
        whereExtra = `AND (p.created_at < $4::timestamptz OR (p.created_at = $4::timestamptz AND p.id < $5::uuid))`;
      }

      const { rows } = await query(
        `${FEED_ROW_SELECT}
         WHERE ($2::text IS NULL OR p.mood_tag = $2::text)
           ${whereExtra}
         ORDER BY p.is_featured DESC, p.priority DESC, p.created_at DESC, p.id DESC
         LIMIT $3`,
        params,
      );

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last.created_at, last.id) : null;
      const body = { poems: pageRows, nextCursor };

      if (cacheKey) {
        if (feedCache.size > 100) feedCache.clear();
        feedCache.set(cacheKey, { at: Date.now(), body });
      }
      return res.json(body);
    } catch (err) {
      console.error("[API] /feed failed:", err);
      return res.status(500).json({ error: "Could not load poetry feed." });
    }
  });

  router.get("/poems/pinned", requireDb, optionalAuth, async (req, res) => {
    let viewerUid = null;
    if (req.authUser) {
      const shayar = await resolveOrSyncShayar(req.authUser).catch(() => null);
      viewerUid = shayar?.poetId || null;
    }
    try {
      const { rows } = await query(
        `${FEED_ROW_SELECT}
         WHERE p.is_featured = true
            OR (p.seed_words IS NOT NULL AND p.seed_words @> ARRAY['__ek_featured']::text[])
         ORDER BY p.priority DESC, p.created_at DESC
         LIMIT 25`,
        [viewerUid],
      );
      return res.json({ poems: rows });
    } catch (err) {
      console.error("[API] /poems/pinned failed:", err);
      return res.status(500).json({ error: "Could not load featured poems." });
    }
  });

  router.get("/poems/:id", requireDb, optionalAuth, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(404).json({ error: "Poem not found." });

    let viewerUid = null;
    if (req.authUser) {
      const shayar = await resolveOrSyncShayar(req.authUser).catch(() => null);
      viewerUid = shayar?.poetId || null;
    }

    try {
      const { rows } = await query(
        `${FEED_ROW_SELECT}
         WHERE p.id = $2::uuid
         LIMIT 1`,
        [viewerUid, id],
      );
      if (!rows[0]) return res.status(404).json({ error: "Poem not found." });

      const comments = await query(
        `SELECT c.id, c.comment_text, c.created_at, s.takhallus
         FROM public.comments c
         LEFT JOIN public.public_shayars s ON s.shayar_uid = c.shayar_uid
         WHERE c.poem_id = $1::uuid
         ORDER BY c.created_at ASC
         LIMIT 100`,
        [id],
      );
      return res.json({ poem: { ...rows[0], recent_comments: comments.rows } });
    } catch (err) {
      console.error("[API] GET /poems/:id failed:", err);
      return res.status(500).json({ error: "Could not load poem." });
    }
  });

  const CreatePoemSchema = z.object({
    hinglish: z.array(z.string().max(400)).min(1).max(80),
    hindi: z.array(z.string().max(400)).max(80).optional(),
    urdu: z.array(z.string().max(400)).max(80).optional(),
    english: z.array(z.string().max(400)).max(80).optional(),
    moodTag: z.string().trim().min(1).max(50),
    formatType: z.string().trim().max(40).optional().default("Sher"),
    seedWords: z.array(z.string().trim().max(40)).max(12).optional().default([]),
    isGumnaam: z.boolean().optional().default(false),
    featured: z.boolean().optional().default(false),
  });

  router.post("/poems", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const parsed = CreatePoemSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid poem payload.", details: parsed.error.flatten() });
    }

    const d = parsed.data;
    const hinglishText = cleanTextLines(d.hinglish);
    if (!hinglishText) {
      return res.status(400).json({ error: "Poem lines cannot be empty." });
    }

    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      if (d.featured && !shayar.isAdmin) {
        return res.status(403).json({ error: "Editor privileges required to feature poems." });
      }

      if (!shayar.isAdmin) {
        const recent = await query(
          `SELECT count(*)::int AS cnt FROM public.poems
            WHERE shayar_uid = $1 AND created_at > now() - interval '1 hour'`,
          [shayar.poetId],
        );
        if ((recent.rows[0]?.cnt ?? 0) >= 10) {
          return res.status(429).json({ error: "Publish limit reached (10 poems/hour)." });
        }
      }

      const seedWords = Array.from(
        new Set([
          ...d.seedWords.filter((w) => w && w !== "__ek_featured"),
          ...(d.featured ? ["__ek_featured"] : []),
        ]),
      );

      const created = await withTransaction(async (client) => {
        const ins = await client.query(
          `INSERT INTO public.poems (
             shayar_uid, hinglish_text, hindi_text, urdu_text, english_translation,
             mood_tag, format_type, seed_words, is_gumnaam, is_featured, priority
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING id`,
          [
            shayar.poetId,
            hinglishText,
            cleanTextLines(d.hindi) || hinglishText,
            cleanTextLines(d.urdu) || hinglishText,
            cleanTextLines(d.english) || null,
            d.moodTag,
            d.formatType,
            seedWords,
            d.isGumnaam,
            d.featured,
            d.featured ? 100 : 0,
          ],
        );
        const poemId = ins.rows[0].id;
        await client.query(
          `INSERT INTO public.poem_stats (poem_id, daad_count) VALUES ($1, 0) ON CONFLICT DO NOTHING`,
          [poemId],
        );
        const fetched = await client.query(
          `${FEED_ROW_SELECT} WHERE p.id = $2::uuid LIMIT 1`,
          [shayar.poetId, poemId],
        );
        return fetched.rows[0];
      });

      invalidateFeedCache();
      return res.status(201).json({ poem: created });
    } catch (err) {
      console.error("[API] POST /poems failed:", err);
      return res.status(500).json({ error: "Could not publish poem." });
    }
  });

  router.delete("/poems/:id", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid poem ID." });

    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const result = shayar.isAdmin
        ? await query(`DELETE FROM public.poems WHERE id = $1::uuid`, [id])
        : await query(`DELETE FROM public.poems WHERE id = $1::uuid AND shayar_uid = $2`, [
            id,
            shayar.poetId,
          ]);
      if (result.rowCount === 0) {
        return res.status(404).json({ error: "Poem not found or not owned by you." });
      }
      invalidateFeedCache();
      return res.json({ ok: true });
    } catch (err) {
      console.error("[API] DELETE /poems/:id failed:", err);
      return res.status(500).json({ error: "Could not delete poem." });
    }
  });

  router.patch("/poems/:id/translations", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid poem ID." });
    const schema = z.object({
      hinglish: z.array(z.string().max(400)).min(1).max(80),
      hindi: z.array(z.string().max(400)).min(1).max(80),
      urdu: z.array(z.string().max(400)).min(1).max(80),
      english: z.array(z.string().max(400)).min(1).max(80),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid translation payload." });

    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const { rowCount } = await query(
        `UPDATE public.poems
            SET hinglish_text = $2,
                hindi_text = $3,
                urdu_text = $4,
                english_translation = $5,
                updated_at = now()
          WHERE id = $1::uuid
            AND ($6::boolean = true OR shayar_uid = $7)`,
        [
          id,
          cleanTextLines(parsed.data.hinglish),
          cleanTextLines(parsed.data.hindi),
          cleanTextLines(parsed.data.urdu),
          cleanTextLines(parsed.data.english),
          shayar.isAdmin,
          shayar.poetId,
        ],
      );
      if (rowCount === 0) return res.status(404).json({ error: "Poem not found or forbidden." });
      invalidateFeedCache();
      return res.json({ ok: true });
    } catch (err) {
      console.error("[API] PATCH /poems/:id/translations failed:", err);
      return res.status(500).json({ error: "Could not update translations." });
    }
  });

  router.get("/poems/:id/comments", requireDb, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.json({ comments: [] });
    try {
      const { rows } = await query(
        `SELECT c.id, c.comment_text, c.created_at, s.takhallus
           FROM public.comments c
           LEFT JOIN public.public_shayars s ON s.shayar_uid = c.shayar_uid
          WHERE c.poem_id = $1::uuid
          ORDER BY c.created_at ASC
          LIMIT 200`,
        [id],
      );
      return res.json({
        comments: rows.map((c) => ({
          id: c.id,
          by: c.takhallus || "Reader",
          text: c.comment_text,
        })),
      });
    } catch (err) {
      console.error("[API] GET /poems/:id/comments failed:", err);
      return res.status(500).json({ error: "Could not load comments." });
    }
  });

  router.delete("/comments/:id", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid comment ID." });
    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const { rowCount } = shayar.isAdmin
        ? await query(`DELETE FROM public.comments WHERE id = $1::uuid`, [id])
        : await query(`DELETE FROM public.comments WHERE id = $1::uuid AND shayar_uid = $2`, [
            id,
            shayar.poetId,
          ]);
      if (rowCount === 0) return res.status(404).json({ error: "Comment not found." });
      invalidateFeedCache();
      return res.json({ ok: true });
    } catch (err) {
      console.error("[API] DELETE /comments/:id failed:", err);
      return res.status(500).json({ error: "Could not delete comment." });
    }
  });

  router.get("/poets/:takhallus/count", requireDb, async (req, res) => {
    const takhallus = decodeURIComponent(String(req.params.takhallus || "")).trim();
    if (!takhallus) return res.json({ count: 0 });
    try {
      const { rows } = await query(
        `SELECT count(*)::int AS cnt FROM public.safe_poems_feed WHERE takhallus = $1`,
        [takhallus],
      );
      return res.json({ count: rows[0]?.cnt ?? 0 });
    } catch {
      return res.status(500).json({ error: "Could not count poet works." });
    }
  });

  router.post("/poems/:id/like", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid poem ID." });

    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const result = await withTransaction(async (client) => {
        const existing = await client.query(
          `SELECT id FROM public.poem_likes WHERE poem_id = $1::uuid AND shayar_uid = $2`,
          [id, shayar.poetId],
        );
        let liked;
        if (existing.rows[0]) {
          await client.query(`DELETE FROM public.poem_likes WHERE id = $1`, [existing.rows[0].id]);
          liked = false;
        } else {
          await client.query(
            `INSERT INTO public.poem_likes (poem_id, shayar_uid) VALUES ($1::uuid, $2)
             ON CONFLICT (poem_id, shayar_uid) DO NOTHING`,
            [id, shayar.poetId],
          );
          liked = true;
        }
        const stat = await client.query(
          `SELECT daad_count FROM public.poem_stats WHERE poem_id = $1::uuid`,
          [id],
        );
        return { liked, daad: stat.rows[0]?.daad_count ?? 0 };
      });
      invalidateFeedCache();
      return res.json(result);
    } catch (err) {
      console.error("[API] /poems/:id/like failed:", err);
      return res.status(500).json({ error: "Could not update appreciation." });
    }
  });

  router.post("/poems/:id/bookmark", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid poem ID." });

    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const existing = await query(
        `SELECT id FROM public.bookmarks WHERE poem_id = $1::uuid AND shayar_uid = $2`,
        [id, shayar.poetId],
      );
      if (existing.rows[0]) {
        await query(`DELETE FROM public.bookmarks WHERE id = $1`, [existing.rows[0].id]);
        return res.json({ saved: false });
      }
      await query(
        `INSERT INTO public.bookmarks (poem_id, shayar_uid) VALUES ($1::uuid, $2)
         ON CONFLICT (poem_id, shayar_uid) DO NOTHING`,
        [id, shayar.poetId],
      );
      return res.json({ saved: true });
    } catch (err) {
      console.error("[API] /poems/:id/bookmark failed:", err);
      return res.status(500).json({ error: "Could not update bookmark." });
    }
  });

  router.post("/poems/:id/comments", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid poem ID." });

    const schema = z.object({ commentText: z.string().trim().min(1).max(600) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Comment must be between 1 and 600 characters." });
    }

    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const recent = await query(
        `SELECT count(*)::int AS cnt FROM public.comments
          WHERE shayar_uid = $1 AND created_at > now() - interval '10 minutes'`,
        [shayar.poetId],
      );
      if ((recent.rows[0]?.cnt ?? 0) >= 15) {
        return res.status(429).json({ error: "Comment limit reached (15/10 minutes)." });
      }

      const ins = await query(
        `INSERT INTO public.comments (poem_id, shayar_uid, comment_text)
         VALUES ($1::uuid, $2, $3)
         RETURNING id, comment_text, created_at`,
        [id, shayar.poetId, parsed.data.commentText],
      );
      invalidateFeedCache();
      return res.status(201).json({
        comment: {
          id: ins.rows[0].id,
          by: shayar.penName,
          text: ins.rows[0].comment_text,
          createdAt: ins.rows[0].created_at,
        },
      });
    } catch (err) {
      console.error("[API] POST /poems/:id/comments failed:", err);
      return res.status(500).json({ error: "Could not add comment." });
    }
  });

  router.post("/reports", requireDb, optionalAuth, writeLimiter, async (req, res) => {
    const schema = z.object({
      targetType: z.enum(["poem", "comment", "khat"]),
      targetId: z.string().regex(UUID_RE),
      reason: z.string().trim().min(3).max(500),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid report payload." });
    }
    try {
      let reporterUid = null;
      if (req.authUser) {
        const shayar = await resolveOrSyncShayar(req.authUser).catch(() => null);
        reporterUid = shayar?.poetId || null;
      }
      await query(
        `INSERT INTO public.content_reports (reporter_uid, target_type, target_id, reason)
         VALUES ($1, $2, $3::uuid, $4)`,
        [reporterUid, parsed.data.targetType, parsed.data.targetId, parsed.data.reason],
      );
      return res.status(201).json({ ok: true });
    } catch (err) {
      console.error("[API] POST /reports failed:", err);
      return res.status(500).json({ error: "Could not submit report." });
    }
  });

  // ----------------------------------------------------------------
  // 3. SECRET KHATS (Wax-sealed riddle letters with 5-attempt lockout)
  // ----------------------------------------------------------------
  const CreateKhatSchema = z.object({
    recipientIdentifier: z.string().trim().max(120).optional().default("anonymous_recipient"),
    poemContent: z.string().trim().min(1).max(3000),
    clueOne: z.string().trim().min(1).max(250),
    clueTwo: z.string().trim().min(1).max(250),
    secretAnswer: z.string().trim().min(1).max(100),
    waxSealColor: z.enum(["crimson", "royal"]).optional().default("crimson"),
  });

  router.post("/khats", requireDb, requireAuth, writeLimiter, async (req, res) => {
    const parsed = CreateKhatSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid secret letter payload." });
    }
    const d = parsed.data;
    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      const tokenHash = createHash("sha256")
        .update(d.recipientIdentifier.trim().toLowerCase())
        .digest("hex");

      const ins = await query(
        `INSERT INTO public.secret_khats (
           sender_uid, recipient_identifier, recipient_token_hash,
           poem_content, clue_one, clue_two,
           secret_answer, secret_answer_hash, wax_seal_color
         ) VALUES (
           $1, '[REDACTED]', $2,
           $3, $4, $5,
           '[HASHED]', crypt(lower(trim($6)), gen_salt('bf')), $7
         )
         RETURNING id`,
        [
          shayar.poetId,
          tokenHash,
          d.poemContent,
          d.clueOne,
          d.clueTwo,
          d.secretAnswer,
          d.waxSealColor,
        ],
      );
      return res.status(201).json({ id: ins.rows[0].id, from: shayar.penName });
    } catch (err) {
      console.error("[API] POST /khats failed:", err);
      return res.status(500).json({ error: "Could not seal secret letter." });
    }
  });

  router.get("/khats/:id", requireDb, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(404).json({ error: "Letter not found." });

    try {
      const { rows } = await query(
        `SELECT
           k.id, k.poem_content, k.clue_one, k.clue_two, k.wax_seal_color,
           k.is_unlocked, k.created_at,
           CASE WHEN k.is_unlocked THEN s.takhallus ELSE NULL END AS sender_takhallus
         FROM public.secret_khats k
         LEFT JOIN public.public_shayars s ON s.shayar_uid = k.sender_uid
         WHERE k.id = $1::uuid AND k.expires_at > now()
         LIMIT 1`,
        [id],
      );
      if (!rows[0]) return res.status(404).json({ error: "Letter not found or expired." });
      return res.json({ khat: rows[0] });
    } catch (err) {
      console.error("[API] GET /khats/:id failed:", err);
      return res.status(500).json({ error: "Could not fetch secret letter." });
    }
  });

  router.post("/khats/:id/unlock", requireDb, writeLimiter, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(404).json({ error: "Letter not found." });
    const guess = String(req.body?.guess || "").trim();
    if (!guess) return res.status(400).json({ error: "Please enter your guess." });

    try {
      const result = await withTransaction(async (client) => {
        const { rows } = await client.query(
          `SELECT * FROM public.secret_khats
            WHERE id = $1::uuid AND expires_at > now()
            FOR UPDATE`,
          [id],
        );
        const khat = rows[0];
        if (!khat) {
          return { unlocked: false, remainingAttempts: 0, error: "Letter not found or expired" };
        }
        if (khat.locked_until && new Date(khat.locked_until).getTime() > Date.now()) {
          return {
            unlocked: false,
            remainingAttempts: 0,
            error: "Too many failed guesses. Try again in 15 minutes.",
          };
        }
        const senderRes = await client.query(
          `SELECT takhallus FROM public.public_shayars WHERE shayar_uid = $1`,
          [khat.sender_uid],
        );
        const senderName = senderRes.rows[0]?.takhallus || null;

        if (khat.is_unlocked) {
          return { unlocked: true, sender: senderName, remainingAttempts: 5, error: null };
        }

        const verifyRes = await client.query(
          `SELECT ($1::text IS NOT NULL AND $1::text = crypt(lower(trim($2)), $1::text)) AS matched`,
          [khat.secret_answer_hash, guess],
        );
        if (verifyRes.rows[0]?.matched) {
          await client.query(
            `UPDATE public.secret_khats SET is_unlocked = true, failed_attempts = 0 WHERE id = $1::uuid`,
            [id],
          );
          return { unlocked: true, sender: senderName, remainingAttempts: 5, error: null };
        }

        const nextAttempts = (khat.failed_attempts || 0) + 1;
        await client.query(
          `UPDATE public.secret_khats
              SET failed_attempts = $2,
                  locked_until = CASE WHEN $2 >= 5 THEN now() + interval '15 minutes' ELSE NULL END
            WHERE id = $1::uuid`,
          [id, nextAttempts],
        );
        return {
          unlocked: false,
          remainingAttempts: Math.max(0, 5 - nextAttempts),
          error: "Incorrect riddle answer",
        };
      });
      return res.json(result);
    } catch (err) {
      console.error("[API] POST /khats/:id/unlock failed:", err);
      return res.status(500).json({ error: "Could not verify riddle answer." });
    }
  });

  // ----------------------------------------------------------------
  // 4. HUM-NAWA ROOM HEARTBEAT / LEAVE QUOTA GUARD
  // ----------------------------------------------------------------
  router.post("/rooms/heartbeat", requireDb, requireAuth, async (req, res) => {
    const code = String(req.body?.code || "").toUpperCase();
    const role = req.body?.role === "host" ? "host" : "guest";
    if (!ROOM_CODE_RE.test(code)) {
      return res.status(400).json({ error: "Invalid room code." });
    }
    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      await query(
        `INSERT INTO public.room_sessions (room_code, user_uid, role, last_seen)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (room_code, user_uid)
         DO UPDATE SET last_seen = now(), role = EXCLUDED.role`,
        [code, shayar.poetId, role],
      );
      if (Math.random() < 0.05) {
        query(`DELETE FROM public.room_sessions WHERE last_seen < now() - interval '10 minutes'`).catch(
          () => {},
        );
      }
      const cnt = await query(
        `SELECT count(DISTINCT user_uid)::int AS active
           FROM public.room_sessions
          WHERE room_code = $1 AND last_seen > now() - interval '45 seconds'`,
        [code],
      );
      const active = cnt.rows[0]?.active ?? 1;
      return res.json({ active, capacity: 2, ok: active <= 2 });
    } catch (err) {
      console.error("[API] /rooms/heartbeat failed:", err);
      return res.status(500).json({ error: "Room heartbeat failed." });
    }
  });

  router.post("/rooms/leave", requireDb, requireAuth, async (req, res) => {
    const code = String(req.body?.code || "").toUpperCase();
    if (!ROOM_CODE_RE.test(code)) return res.json({ ok: true });
    try {
      const shayar = await resolveOrSyncShayar(req.authUser);
      await query(`DELETE FROM public.room_sessions WHERE room_code = $1 AND user_uid = $2`, [
        code,
        shayar.poetId,
      ]);
      return res.json({ ok: true });
    } catch {
      return res.json({ ok: true });
    }
  });

  // ----------------------------------------------------------------
  // 5. ADMIN DESK API (Strictly guarded by requireAuth + requireAdmin)
  // ----------------------------------------------------------------
  router.get("/admin/session", requireDb, requireAuth, requireAdmin, async (req, res) => {
    return res.json({
      admin: {
        userId: req.authUser.userId,
        email: req.authUser.email,
        penName: req.shayar.penName,
        poetId: req.shayar.poetId,
      },
    });
  });

  router.get("/admin/dashboard", requireDb, requireAuth, requireAdmin, async (_req, res) => {
    try {
      const { rows } = await query(`
        SELECT jsonb_build_object(
          'totals', jsonb_build_object(
            'poets', (SELECT count(*)::int FROM public.public_shayars),
            'poems', (SELECT count(*)::int FROM public.poems),
            'daad', (SELECT count(*)::int FROM public.poem_likes),
            'comments', (SELECT count(*)::int FROM public.comments),
            'featured', (SELECT count(*)::int FROM public.poems WHERE is_featured)
          ),
          'activity', jsonb_build_object(
            'newPoets7d', (SELECT count(*)::int FROM public.public_shayars WHERE created_at >= now() - interval '7 days'),
            'newPoems7d', (SELECT count(*)::int FROM public.poems WHERE created_at >= now() - interval '7 days'),
            'newDaad7d', (SELECT count(*)::int FROM public.poem_likes WHERE created_at >= now() - interval '7 days'),
            'activePoets7d', (SELECT count(DISTINCT shayar_uid)::int FROM public.poems WHERE created_at >= now() - interval '7 days')
          ),
          'topPoems', COALESCE((
            SELECT jsonb_agg(t ORDER BY t.daad_count DESC, t.created_at DESC)
            FROM (
              SELECT f.id, f.shayar_uid AS "poetId", f.takhallus AS poet,
                     f.hinglish_text, f.hindi_text, f.urdu_text, f.english_translation,
                     f.mood_tag, f.format_type, f.daad_count, f.created_at, f.is_gumnaam, f.is_featured
              FROM public.safe_poems_feed f
              ORDER BY f.daad_count DESC, f.created_at DESC
              LIMIT 8
            ) t
          ), '[]'::jsonb),
          'recentPoems', COALESCE((
            SELECT jsonb_agg(t ORDER BY t.created_at DESC)
            FROM (
              SELECT f.id, f.shayar_uid AS "poetId", f.takhallus AS poet,
                     f.hinglish_text, f.hindi_text, f.urdu_text, f.english_translation,
                     f.mood_tag, f.format_type, f.daad_count, f.created_at, f.is_gumnaam, f.is_featured
              FROM public.safe_poems_feed f
              ORDER BY f.created_at DESC
              LIMIT 8
            ) t
          ), '[]'::jsonb),
          'topPoets', COALESCE((
            SELECT jsonb_agg(x ORDER BY x.daad DESC, x.poems DESC)
            FROM (
              SELECT f.shayar_uid AS "poetId", f.takhallus AS "penName",
                     count(*)::int AS poems, COALESCE(sum(f.daad_count), 0)::int AS daad,
                     max(f.created_at) AS "lastPublished", NULL::timestamptz AS "joinedAt"
              FROM public.safe_poems_feed f
              GROUP BY f.shayar_uid, f.takhallus
              ORDER BY daad DESC, poems DESC
              LIMIT 8
            ) x
          ), '[]'::jsonb),
          'recentPoets', COALESCE((
            SELECT jsonb_agg(x ORDER BY x."joinedAt" DESC)
            FROM (
              SELECT s.shayar_uid AS "poetId", s.takhallus AS "penName",
                     0 AS poems, 0 AS daad, NULL::timestamptz AS "lastPublished",
                     s.created_at AS "joinedAt"
              FROM public.public_shayars s
              ORDER BY s.created_at DESC
              LIMIT 8
            ) x
          ), '[]'::jsonb)
        ) AS payload
      `);
      return res.json({ dashboard: rows[0]?.payload || null });
    } catch (err) {
      console.error("[API] /admin/dashboard failed:", err);
      return res.status(500).json({ error: "Could not load admin dashboard." });
    }
  });

  router.get("/admin/poems", requireDb, requireAuth, requireAdmin, async (req, res) => {
    const search = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 40) || 40));
    try {
      const { rows } = await query(
        `SELECT
           f.id, f.shayar_uid AS "poetId", f.takhallus AS poet,
           f.hinglish_text, f.hindi_text, f.urdu_text, f.english_translation,
           f.mood_tag, f.format_type, f.seed_words, f.daad_count,
           f.created_at, f.is_gumnaam, f.is_featured
         FROM public.safe_poems_feed f
         WHERE $1 = ''
            OR f.hinglish_text ILIKE '%' || $1 || '%'
            OR COALESCE(f.takhallus, '') ILIKE '%' || $1 || '%'
            OR COALESCE(f.mood_tag, '') ILIKE '%' || $1 || '%'
            OR COALESCE(array_to_string(f.seed_words, ' '), '') ILIKE '%' || $1 || '%'
         ORDER BY f.is_featured DESC, f.priority DESC, f.created_at DESC
         LIMIT $2`,
        [search, limit],
      );
      return res.json({ poems: rows });
    } catch (err) {
      console.error("[API] /admin/poems failed:", err);
      return res.status(500).json({ error: "Could not list poems." });
    }
  });

  router.post("/admin/poems/:id/priority", requireDb, requireAuth, requireAdmin, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid poem ID." });
    const featured = Boolean(req.body?.featured);
    const priority = Math.max(0, Number(req.body?.priority ?? 100) || 100);
    try {
      const { rowCount } = await query(
        `UPDATE public.poems
            SET is_featured = $2,
                priority = CASE WHEN $2 THEN GREATEST($3::int, 1) ELSE 0 END,
                updated_at = now()
          WHERE id = $1::uuid`,
        [id, featured, priority],
      );
      if (rowCount === 0) return res.status(404).json({ error: "Poem not found." });
      invalidateFeedCache();
      return res.json({ ok: true });
    } catch (err) {
      console.error("[API] /admin/poems/:id/priority failed:", err);
      return res.status(500).json({ error: "Could not update poem priority." });
    }
  });

  router.delete("/admin/poems/:id", requireDb, requireAuth, requireAdmin, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid poem ID." });
    try {
      const { rowCount } = await query(`DELETE FROM public.poems WHERE id = $1::uuid`, [id]);
      if (rowCount === 0) return res.status(404).json({ error: "Poem not found." });
      invalidateFeedCache();
      return res.json({ ok: true });
    } catch (err) {
      console.error("[API] DELETE /admin/poems/:id failed:", err);
      return res.status(500).json({ error: "Could not delete poem." });
    }
  });

  router.get("/admin/reports", requireDb, requireAuth, requireAdmin, async (_req, res) => {
    try {
      const { rows } = await query(`
        SELECT
          r.id, r.target_type AS "targetType", r.target_id AS "targetId",
          r.reason, r.status, r.created_at AS "createdAt",
          CASE
            WHEN r.target_type = 'poem' THEN (SELECT left(p.hinglish_text, 160) FROM public.poems p WHERE p.id = r.target_id)
            WHEN r.target_type = 'comment' THEN (SELECT left(c.comment_text, 160) FROM public.comments c WHERE c.id = r.target_id)
            ELSE NULL
          END AS preview
        FROM public.content_reports r
        ORDER BY
          CASE r.status WHEN 'pending' THEN 0 WHEN 'reviewed' THEN 1 ELSE 2 END,
          r.created_at DESC
        LIMIT 50
      `);
      return res.json({ reports: rows });
    } catch (err) {
      console.error("[API] /admin/reports failed:", err);
      return res.status(500).json({ error: "Could not load reports." });
    }
  });

  router.patch("/admin/reports/:id", requireDb, requireAuth, requireAdmin, async (req, res) => {
    const id = String(req.params.id || "");
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "Invalid report ID." });
    const status = req.body?.status;
    if (!["pending", "reviewed", "removed"].includes(status)) {
      return res.status(400).json({ error: "Invalid report status." });
    }
    try {
      const updated = await withTransaction(async (client) => {
        const rep = await client.query(
          `SELECT * FROM public.content_reports WHERE id = $1::uuid FOR UPDATE`,
          [id],
        );
        const row = rep.rows[0];
        if (!row) return false;
        if (status === "removed") {
          if (row.target_type === "poem") {
            await client.query(`DELETE FROM public.poems WHERE id = $1::uuid`, [row.target_id]);
          } else if (row.target_type === "comment") {
            await client.query(`DELETE FROM public.comments WHERE id = $1::uuid`, [row.target_id]);
          } else if (row.target_type === "khat") {
            await client.query(`DELETE FROM public.secret_khats WHERE id = $1::uuid`, [row.target_id]);
          }
          invalidateFeedCache();
        }
        await client.query(`UPDATE public.content_reports SET status = $2 WHERE id = $1::uuid`, [
          id,
          status,
        ]);
        return true;
      });
      if (!updated) return res.status(404).json({ error: "Report not found." });
      return res.json({ ok: true });
    } catch (err) {
      console.error("[API] PATCH /admin/reports/:id failed:", err);
      return res.status(500).json({ error: "Could not update report." });
    }
  });

  return router;
}

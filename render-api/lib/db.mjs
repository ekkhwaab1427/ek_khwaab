import pg from "pg";
import { randomBytes } from "node:crypto";

const { Pool } = pg;

let pool = null;

function resolveDbUrl() {
  return (process.env.DATABASE_URL || process.env.NEON_DATABASE_URL || "").trim();
}

export function hasDb() {
  return Boolean(resolveDbUrl());
}

export function getPool() {
  if (pool) return pool;
  const raw = resolveDbUrl();
  if (!raw) return null;

  // Normalize channel_binding & sslmode for clean pg-connection-string TLS verification.
  const connectionString = raw
    .replace(/[?&]channel_binding=[^&]*/gi, (m) => (m.startsWith("?") ? "?" : ""))
    .replace(/([?&])sslmode=require(?=&|$)/gi, "$1sslmode=verify-full")
    .replace(/\?&/, "?")
    .replace(/\?$/, "");

  pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: true },
    max: Number(process.env.PG_POOL_MAX ?? 20),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
  });

  pool.on("error", (err) => {
    console.error("[Neon Pool] unexpected idle client error:", err.message);
  });

  return pool;
}

export async function query(text, params = []) {
  const p = getPool();
  if (!p) throw new Error("database_not_configured");
  return p.query(text, params);
}

export async function withTransaction(fn) {
  const p = getPool();
  if (!p) throw new Error("database_not_configured");
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback errors after broken socket
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function pingDb() {
  if (!hasDb()) return { ok: false, reason: "db_url_missing" };
  try {
    await query("SELECT 1");
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

export async function closeDb() {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end().catch(() => {});
}

export function normalizePenName(raw) {
  return String(raw || "")
    .trim()
    .replace(/^@/, "")
    .replace(/[\s-]+/g, "_")
    .slice(0, 36);
}

export function normalizePoetId(raw, fallbackUuid) {
  const cleaned = String(raw || "").trim();
  if (!cleaned) {
    const suffix = fallbackUuid
      ? fallbackUuid.replace(/-/g, "").slice(0, 6).toUpperCase()
      : randomBytes(3).toString("hex").toUpperCase();
    return `#EK-${suffix}`;
  }
  return cleaned.startsWith("#") ? cleaned : `#${cleaned}`;
}

export async function isAppAdmin(userId) {
  if (!userId) return false;
  const { rows } = await query(
    `SELECT (
       EXISTS (SELECT 1 FROM public.app_admins WHERE auth_user_id = $1)
       OR EXISTS (SELECT 1 FROM neon_auth."user" WHERE id = $1 AND lower(COALESCE(role, '')) = 'admin')
     ) AS allowed`,
    [userId],
  );
  return Boolean(rows[0]?.allowed);
}

/**
 * Look up or provision the split-vault & public_shayars identity for an
 * authenticated Neon Auth user (supports both Email/OTP signup & Google OAuth).
 */
export async function resolveOrSyncShayar(authUser, preferred = {}) {
  const existing = await query(
    `SELECT shayar_uid, takhallus, takhallus_meaning, vibe_category, avatar_color
       FROM public.public_shayars
      WHERE auth_user_id = $1
      LIMIT 1`,
    [authUser.userId],
  );

  const adminFlag = await isAppAdmin(authUser.userId);

  if (existing.rows[0]) {
    const row = existing.rows[0];
    return {
      userId: authUser.userId,
      poetId: row.shayar_uid,
      penName: row.takhallus,
      takhallusMeaning: row.takhallus_meaning || undefined,
      vibeCategory: row.vibe_category || undefined,
      fullName: authUser.name || undefined,
      isAdmin: adminFlag,
      isNewProfile: false,
    };
  }

  // First login (e.g. Google OAuth or freshly verified email signup): provision cleanly.
  const email = (authUser.email || `${authUser.userId}@ekkhwaab.local`).toLowerCase();
  const fullName =
    String(preferred.fullName || authUser.name || "").trim() || "Anonymous Poet";

  const baseRaw =
    preferred.penName ||
    authUser.name ||
    email.split("@")[0] ||
    "Musafir";
  let candidatePen = normalizePenName(baseRaw);
  if (candidatePen.length < 2) candidatePen = `Shayar_${authUser.userId.slice(0, 4)}`;

  const requestedUid = normalizePoetId(preferred.poetId, "");
  const fallbackUid = `#EK-${randomBytes(3).toString("hex").toUpperCase()}`;

  return withTransaction(async (client) => {
    await client.query(
      `INSERT INTO public.private_user_vault (auth_user_id, real_full_name, email, phone_number)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (auth_user_id) DO UPDATE
         SET real_full_name = CASE
               WHEN public.private_user_vault.real_full_name = 'Anonymous Poet' THEN EXCLUDED.real_full_name
               ELSE public.private_user_vault.real_full_name
             END,
             email = EXCLUDED.email,
             updated_at = now()`,
      [authUser.userId, fullName, email, preferred.phone || null],
    );

    // Re-check inside tx in case two simultaneous logins raced
    const raced = await client.query(
      `SELECT shayar_uid, takhallus, takhallus_meaning, vibe_category
         FROM public.public_shayars
        WHERE auth_user_id = $1
        LIMIT 1`,
      [authUser.userId],
    );
    if (raced.rows[0]) {
      return {
        userId: authUser.userId,
        poetId: raced.rows[0].shayar_uid,
        penName: raced.rows[0].takhallus,
        fullName,
        isAdmin: adminFlag,
        isNewProfile: false,
      };
    }

    const uidConflict = await client.query(
      `SELECT 1 FROM public.public_shayars WHERE shayar_uid = $1 LIMIT 1`,
      [requestedUid],
    );
    const finalUid = uidConflict.rows.length > 0 ? fallbackUid : requestedUid;

    const penConflict = await client.query(
      `SELECT 1 FROM public.public_shayars WHERE lower(takhallus) = lower($1) LIMIT 1`,
      [candidatePen],
    );
    const finalPen =
      penConflict.rows.length > 0
        ? `${candidatePen.slice(0, 30)}_${authUser.userId.replace(/-/g, "").slice(0, 4)}`
        : candidatePen;

    const inserted = await client.query(
      `INSERT INTO public.public_shayars (
         auth_user_id, shayar_uid, takhallus, takhallus_meaning, vibe_category
       ) VALUES ($1, $2, $3, $4, $5)
       RETURNING shayar_uid, takhallus, takhallus_meaning, vibe_category`,
      [
        authUser.userId,
        finalUid,
        finalPen,
        preferred.takhallusMeaning?.trim() || null,
        preferred.vibeCategory?.trim() || "Late Night Solitude",
      ],
    );

    return {
      userId: authUser.userId,
      poetId: inserted.rows[0].shayar_uid,
      penName: inserted.rows[0].takhallus,
      takhallusMeaning: inserted.rows[0].takhallus_meaning || undefined,
      vibeCategory: inserted.rows[0].vibe_category || undefined,
      fullName,
      isAdmin: adminFlag,
      isNewProfile: true,
    };
  });
}

#!/usr/bin/env node
/**
 * Migrate public Ek Khwaab data from Supabase -> Neon Postgres,
 * provision the Neon Auth editor account (when ADMIN_EMAIL / ADMIN_PASSWORD
 * are passed in runtime env), and seed all 8 featured Lucky & betiii shayaris.
 *
 * Usage (PowerShell):
 *   $env:ADMIN_EMAIL="dikshanti@ekkhwaab.com"
 *   $env:ADMIN_PASSWORD="<password>"
 *   node scripts/migrate-supabase-to-neon.mjs
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const pg = require(path.resolve("render-api/node_modules/pg"));
const { Client } = pg;

function loadEnv() {
  const merged = { ...process.env };
  for (const file of [".env", ".env.local", "render-api/.env"]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
      const idx = trimmed.indexOf("=");
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
      if (!(key in merged) || file === ".env.local") {
        merged[key] = val;
      }
    }
  }
  return merged;
}

const env = loadEnv();
const NEON_DB_URL = (env.NEON_DATABASE_URL || env.DATABASE_URL || "").trim();
const NEON_AUTH_URL = (env.VITE_NEON_AUTH_URL || env.NEON_AUTH_URL || "").replace(/\/+$/, "");
const SITE_ORIGIN = (env.VITE_SITE_URL || env.SITE_URL || "https://ekkhwaab.in").replace(/\/+$/, "");
const SB_URL = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "").replace(/\/+$/, "");
const SB_ANON = (env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || "").trim();
const SB_SERVICE = (env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
const ADMIN_EMAIL = (env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_PASSWORD = env.ADMIN_PASSWORD || "";

if (!NEON_DB_URL) {
  throw new Error("Missing DATABASE_URL / NEON_DATABASE_URL in env.");
}

function normalizeFingerprint(hinglishText) {
  return String(hinglishText || "")
    .split(/\r?\n/)
    .slice(0, 2)
    .join(" ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

async function fetchSupabaseRows(table, key) {
  const res = await fetch(`${SB_URL}/rest/v1/${table}?select=*`, {
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) return { rows: [], error: `${table}: HTTP ${res.status}` };
  const rows = await res.json();
  return { rows: Array.isArray(rows) ? rows : [], error: null };
}

async function ensureAdminAccount(client) {
  if (!ADMIN_EMAIL) {
    console.log("• Skipping admin account creation (ADMIN_EMAIL not set).");
    return null;
  }

  let existing = await client.query(
    `SELECT id, email, "emailVerified", role FROM neon_auth."user" WHERE lower(email) = lower($1) LIMIT 1`,
    [ADMIN_EMAIL],
  );

  let authUserId = existing.rows[0]?.id || null;

  if (!authUserId) {
    if (!ADMIN_PASSWORD) {
      throw new Error("Admin user missing in neon_auth.user and ADMIN_PASSWORD is empty.");
    }
    if (!NEON_AUTH_URL) {
      throw new Error("NEON_AUTH_URL is required to sign up the admin account.");
    }
    const res = await fetch(`${NEON_AUTH_URL}/sign-up/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: SITE_ORIGIN,
      },
      body: JSON.stringify({
        name: "Dikshanti Jain",
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
      }),
    });
    const text = await res.text();
    let body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      // keep empty
    }
    if (!res.ok) {
      throw new Error(`Neon Auth admin sign-up failed (${res.status}): ${body.message || text}`);
    }
    authUserId = body.user?.id || null;
    if (!authUserId) {
      existing = await client.query(
        `SELECT id FROM neon_auth."user" WHERE lower(email) = lower($1) LIMIT 1`,
        [ADMIN_EMAIL],
      );
      authUserId = existing.rows[0]?.id;
    }
    console.log(`✓ Created Neon Auth admin user: ${ADMIN_EMAIL} (${authUserId})`);
  } else {
    console.log(`• Neon Auth admin user already exists: ${ADMIN_EMAIL} (${authUserId})`);
  }

  if (!authUserId) {
    throw new Error("Unable to resolve admin auth_user_id after sign-up.");
  }

  // Verify email & grant admin role in neon_auth."user"
  await client.query(
    `UPDATE neon_auth."user"
        SET "emailVerified" = true,
            role = 'admin',
            "updatedAt" = now()
      WHERE id = $1`,
    [authUserId],
  );

  await client.query(
    `INSERT INTO public.private_user_vault (auth_user_id, real_full_name, email)
     VALUES ($1, $2, $3)
     ON CONFLICT (auth_user_id) DO UPDATE
       SET real_full_name = EXCLUDED.real_full_name,
           email = EXCLUDED.email,
           updated_at = now()`,
    [authUserId, "Dikshanti Jain", ADMIN_EMAIL],
  );

  const existingShayar = await client.query(
    `SELECT shayar_uid, takhallus FROM public.public_shayars WHERE auth_user_id = $1 LIMIT 1`,
    [authUserId],
  );
  let adminUid = existingShayar.rows[0]?.shayar_uid;

  if (!adminUid) {
    adminUid = "#EK-0001";
    await client.query(
      `INSERT INTO public.public_shayars (
         auth_user_id, shayar_uid, takhallus, takhallus_meaning, vibe_category, avatar_color
       ) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (shayar_uid) DO UPDATE
         SET auth_user_id = COALESCE(public.public_shayars.auth_user_id, EXCLUDED.auth_user_id),
             updated_at = now()`,
      [
        authUserId,
        adminUid,
        "Dikshanti",
        "Founder & Editor of Ek Khwaab",
        "Philosophy & Truth",
        "crimson",
      ],
    );
  }

  await client.query(
    `INSERT INTO public.app_admins (auth_user_id, email, note)
     VALUES ($1, $2, 'Primary Editor / Founder')
     ON CONFLICT (auth_user_id) DO UPDATE
       SET email = EXCLUDED.email`,
    [authUserId, ADMIN_EMAIL],
  );

  console.log(`✓ Admin profile synced: ${adminUid} + app_admins enabled.`);
  return adminUid;
}

async function migrateOldSupabase(client) {
  if (!SB_URL || (!SB_SERVICE && !SB_ANON)) {
    console.log("• Skipping Supabase export (SUPABASE_URL / key not configured).");
    return;
  }

  const readKey = SB_SERVICE || SB_ANON;

  // Optional full auth.users migration if service_role is explicitly supplied
  if (SB_SERVICE) {
    const authRes = await fetch(`${SB_URL}/auth/v1/admin/users?page=1&per_page=1000`, {
      headers: {
        apikey: SB_SERVICE,
        Authorization: `Bearer ${SB_SERVICE}`,
      },
    });
    if (authRes.ok) {
      const authJson = await authRes.json();
      const users = Array.isArray(authJson.users) ? authJson.users : [];
      for (const u of users) {
        if (!u.id || !u.email) continue;
        const name =
          u.user_metadata?.full_name ||
          u.user_metadata?.takhallus ||
          u.email.split("@")[0] ||
          "Shayar";
        await client.query(
          `INSERT INTO neon_auth."user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now()), now())
           ON CONFLICT (id) DO NOTHING`,
          [u.id, name, u.email.toLowerCase(), Boolean(u.email_confirmed_at), u.created_at || null],
        );
      }
      console.log(`✓ Imported ${users.length} Supabase auth user identities into neon_auth."user"`);
    }
  } else {
    console.log("• Running without SUPABASE_SERVICE_ROLE_KEY — exporting public tables only.");
  }

  const shayars = await fetchSupabaseRows("public_shayars", readKey);
  for (const s of shayars.rows) {
    await client.query(
      `INSERT INTO public.public_shayars (
         id, auth_user_id, shayar_uid, takhallus, takhallus_meaning, vibe_category, avatar_color, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, now()), COALESCE($9::timestamptz, now()))
       ON CONFLICT (shayar_uid) DO NOTHING`,
      [
        s.id,
        s.auth_user_id || null,
        s.shayar_uid,
        s.takhallus,
        s.takhallus_meaning || null,
        s.vibe_category || null,
        s.avatar_color || "royal",
        s.created_at || null,
        s.updated_at || null,
      ],
    );
  }
  console.log(`✓ Migrated public_shayars (${shayars.rows.length} rows inspected)`);

  const poems = await fetchSupabaseRows("poems", readKey);
  for (const p of poems.rows) {
    await client.query(
      `INSERT INTO public.poems (
         id, shayar_uid, hinglish_text, hindi_text, urdu_text, english_translation,
         mood_tag, format_type, seed_words, is_gumnaam, daad_count, is_featured, priority, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, COALESCE($10, false), COALESCE($11, 0), COALESCE($12, false), COALESCE($13, 0),
         COALESCE($14::timestamptz, now()), COALESCE($15::timestamptz, now())
       ) ON CONFLICT (id) DO NOTHING`,
      [
        p.id,
        p.shayar_uid,
        p.hinglish_text,
        p.hindi_text || "",
        p.urdu_text || "",
        p.english_translation || null,
        p.mood_tag || "Unspoken Love",
        p.format_type || "Sher",
        Array.isArray(p.seed_words) ? p.seed_words : [],
        Boolean(p.is_gumnaam),
        Number(p.daad_count || 0),
        Boolean(p.is_featured) || (Array.isArray(p.seed_words) && p.seed_words.includes("__ek_featured")),
        Number(p.priority || 0),
        p.created_at || null,
        p.updated_at || null,
      ],
    );
    await client.query(
      `INSERT INTO public.poem_stats (poem_id, daad_count)
       VALUES ($1, $2) ON CONFLICT (poem_id) DO NOTHING`,
      [p.id, Number(p.daad_count || 0)],
    );
  }
  console.log(`✓ Migrated poems (${poems.rows.length} rows inspected)`);

  const likes = await fetchSupabaseRows("poem_likes", readKey);
  for (const l of likes.rows) {
    await client.query(
      `INSERT INTO public.poem_likes (id, poem_id, shayar_uid, created_at)
       VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()))
       ON CONFLICT (poem_id, shayar_uid) DO NOTHING`,
      [l.id, l.poem_id, l.shayar_uid, l.created_at || null],
    );
  }
  console.log(`✓ Migrated poem_likes (${likes.rows.length} rows inspected)`);
}

async function seedCuratedBatch(client, adminUid) {
  const batchPath = path.resolve("scripts/batch-lucky-betiii.json");
  if (!existsSync(batchPath)) return;
  const items = JSON.parse(readFileSync(batchPath, "utf8"));
  if (!Array.isArray(items) || items.length === 0) return;

  const publisherUid = adminUid || "#EK-6032";
  const existing = await client.query(`SELECT id, hinglish_text FROM public.poems`);
  const existingKeys = new Set(existing.rows.map((r) => normalizeFingerprint(r.hinglish_text)));

  let inserted = 0;
  for (const item of items) {
    const hinglishText = Array.isArray(item.hinglish) ? item.hinglish.join("\n").trim() : "";
    if (!hinglishText) continue;
    const fp = normalizeFingerprint(hinglishText);
    if (existingKeys.has(fp)) {
      console.log(`  - Skip duplicate poem: ${item.title}`);
      continue;
    }

    const seedWords = Array.from(
      new Set(["__ek_featured", ...(Array.isArray(item.tags) ? item.tags : [])]),
    );
    const { rows } = await client.query(
      `INSERT INTO public.poems (
         shayar_uid, hinglish_text, hindi_text, urdu_text, english_translation,
         mood_tag, format_type, seed_words, is_gumnaam, is_featured, priority
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9, $10)
       RETURNING id`,
      [
        publisherUid,
        hinglishText,
        Array.isArray(item.hindi) ? item.hindi.join("\n").trim() : "",
        Array.isArray(item.urdu) ? item.urdu.join("\n").trim() : "",
        Array.isArray(item.english) ? item.english.join("\n").trim() : null,
        item.moodTag || "Unspoken Love",
        item.formatType || "Nazm",
        seedWords,
        true,
        Math.max(1, Number(item.priority ?? 100)),
      ],
    );
    const poemId = rows[0].id;
    await client.query(
      `INSERT INTO public.poem_stats (poem_id, daad_count) VALUES ($1, 0) ON CONFLICT DO NOTHING`,
      [poemId],
    );
    existingKeys.add(fp);
    inserted += 1;
    console.log(`  ✓ Seeded featured poem: ${item.title} (${poemId})`);
  }
  console.log(`✓ Batch complete: inserted ${inserted}/${items.length} shayaris.`);
}

async function main() {
  // Strip channel_binding query param if node-pg complains; TLS sslmode=require stays intact
  const cleanDsn = NEON_DB_URL.replace(/&?channel_binding=[^&]*/i, "");
  const client = new Client({ connectionString: cleanDsn, ssl: { rejectUnauthorized: true } });
  await client.connect();
  try {
    await migrateOldSupabase(client);
    const adminUid = await ensureAdminAccount(client);
    await seedCuratedBatch(client, adminUid);

    const counts = await client.query(`
      SELECT
        (SELECT count(*)::int FROM neon_auth."user") AS auth_users,
        (SELECT count(*)::int FROM public.public_shayars) AS shayars,
        (SELECT count(*)::int FROM public.poems) AS poems,
        (SELECT count(*)::int FROM public.poems WHERE is_featured) AS featured,
        (SELECT count(*)::int FROM public.poem_likes) AS likes,
        (SELECT count(*)::int FROM public.app_admins) AS admins
    `);
    console.log("LIVE NEON TOTALS:", counts.rows[0]);
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error("Migration error:", err.message);
  process.exit(1);
});

#!/usr/bin/env node
/**
 * Admin Batch Publisher for Ek Khwaab.
 *
 * Authenticates via Supabase Auth using runtime environment credentials
 * (never commit secrets or passwords to git), resolves the editor's #EK-ID,
 * checks for duplicates, and publishes all entries in the target JSON batch.
 *
 * Usage:
 *   $env:ADMIN_EMAIL="dikshanti@ekkhwaab.com"; $env:ADMIN_PASSWORD="..."; node scripts/publish-batch.mjs
 *   node scripts/publish-batch.mjs --dry-run
 *   node scripts/publish-batch.mjs --file=scripts/batch-lucky-betiii.json
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const DEFAULT_BATCH_FILE = "scripts/batch-lucky-betiii.json";
const FEATURED_MARKER = "__ek_featured";

function loadEnvFiles() {
  const merged = { ...process.env };
  for (const file of [".env", ".env.local"]) {
    if (!existsSync(file)) continue;
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
      const idx = trimmed.indexOf("=");
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed
        .slice(idx + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (!(key in merged) || file === ".env.local") {
        merged[key] = val;
      }
    }
  }
  return merged;
}

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const fileArg = args.find((a) => a.startsWith("--file="))?.slice("--file=".length);
const batchPath = path.resolve(fileArg || DEFAULT_BATCH_FILE);

const env = loadEnvFiles();
const SUPABASE_URL = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "").replace(/\/+$/, "");
const ANON_KEY = env.SUPABASE_PUBLISHABLE_KEY || env.VITE_SUPABASE_PUBLISHABLE_KEY || "";
const SERVICE_ROLE_KEY = env.SUPABASE_SERVICE_ROLE_KEY || "";
const ADMIN_EMAIL = (env.ADMIN_EMAIL || "").trim().toLowerCase();
const ADMIN_PASSWORD = env.ADMIN_PASSWORD || "";

function fail(msg) {
  console.error(`✖ ${msg}`);
  process.exitCode = 1;
  throw new Error(msg);
}

function validateBatch(items) {
  if (!Array.isArray(items) || items.length === 0) {
    fail(`Batch file ${batchPath} must contain a non-empty JSON array.`);
  }
  for (const [idx, item] of items.entries()) {
    if (!Array.isArray(item.hinglish) || item.hinglish.length < 2) {
      fail(`Item #${idx + 1} (${item.title || "untitled"}) has fewer than 2 hinglish lines.`);
    }
    for (const field of ["hinglish", "hindi", "urdu"]) {
      const joined = (item[field] || item.hinglish).join("\n").trim();
      if (!joined || joined.length > 4000) {
        fail(
          `Item #${idx + 1} (${item.title}) ${field} length (${joined.length}) exceeds 4000 chars.`,
        );
      }
    }
  }
}

async function sbFetch(urlPath, { method = "GET", headers = {}, body, token } = {}) {
  const res = await fetch(`${SUPABASE_URL}${urlPath}`, {
    method,
    headers: {
      apikey: ANON_KEY,
      Authorization: `Bearer ${token || ANON_KEY}`,
      "Content-Type": "application/json",
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { ok: res.ok, status: res.status, data: json, raw: text };
}

async function ensureAdminViaServiceRole() {
  if (!SERVICE_ROLE_KEY || !ADMIN_EMAIL || !ADMIN_PASSWORD) return;
  console.log("Checking/creating admin account via Supabase Service Role API...");
  const srHeaders = { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` };

  const listRes = await sbFetch(`/auth/v1/admin/users?page=1&per_page=100`, {
    token: SERVICE_ROLE_KEY,
    headers: srHeaders,
  });
  const users = Array.isArray(listRes.data?.users) ? listRes.data.users : [];
  let user = users.find((u) => String(u.email || "").toLowerCase() === ADMIN_EMAIL);

  if (!user) {
    const createRes = await sbFetch(`/auth/v1/admin/users`, {
      method: "POST",
      token: SERVICE_ROLE_KEY,
      headers: srHeaders,
      body: {
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        email_confirm: true,
        app_metadata: { role: "admin" },
        user_metadata: { takhallus: "Dikshanti_Admin", full_name: "Dikshanti Jain" },
      },
    });
    if (!createRes.ok) {
      fail(`Could not create admin user via Service Role: ${createRes.raw}`);
    }
    user = createRes.data;
    console.log(`✓ Created & confirmed admin user ${ADMIN_EMAIL}`);
  } else {
    await sbFetch(`/auth/v1/admin/users/${user.id}`, {
      method: "PUT",
      token: SERVICE_ROLE_KEY,
      headers: srHeaders,
      body: {
        password: ADMIN_PASSWORD,
        email_confirm: true,
        app_metadata: { ...(user.app_metadata || {}), role: "admin" },
      },
    });
    console.log(`✓ Verified & synced admin role for ${ADMIN_EMAIL}`);
  }
}

async function resolveAdminProfile(user, token) {
  const rpcRes = await sbFetch(`/rest/v1/rpc/get_my_shayar_profile`, {
    method: "POST",
    token,
    body: {},
  });
  if (rpcRes.ok && Array.isArray(rpcRes.data) && rpcRes.data[0]?.shayar_uid) {
    return rpcRes.data[0];
  }

  const qRes = await sbFetch(
    `/rest/v1/public_shayars?select=shayar_uid,takhallus&auth_user_id=eq.${user.id}`,
    { token },
  );
  if (qRes.ok && Array.isArray(qRes.data) && qRes.data[0]?.shayar_uid) {
    return qRes.data[0];
  }

  const fallbackUid = `#EK-${String(user.id).replace(/-/g, "").slice(0, 6).toUpperCase()}`;
  const fallbackPen =
    user.user_metadata?.takhallus ||
    ADMIN_EMAIL.split("@")[0].replace(/\W/g, "_") ||
    "Dikshanti_Admin";

  await sbFetch(`/rest/v1/private_user_vault?on_conflict=auth_user_id`, {
    method: "POST",
    token,
    headers: { Prefer: "resolution=merge-duplicates" },
    body: {
      auth_user_id: user.id,
      real_full_name: user.user_metadata?.full_name || "Dikshanti Jain",
      email: ADMIN_EMAIL,
    },
  });

  await sbFetch(`/rest/v1/public_shayars`, {
    method: "POST",
    token,
    headers: { Prefer: "return=representation" },
    body: {
      auth_user_id: user.id,
      shayar_uid: fallbackUid,
      takhallus: fallbackPen,
      vibe_category: "Philosophy & Truth",
    },
  });

  return { shayar_uid: fallbackUid, takhallus: fallbackPen };
}

async function main() {
  if (!existsSync(batchPath)) fail(`Batch file not found: ${batchPath}`);
  const batch = JSON.parse(readFileSync(batchPath, "utf8"));
  validateBatch(batch);

  console.log(`Loaded ${batch.length} validated shayaris from ${path.basename(batchPath)}.`);
  for (const [i, item] of batch.entries()) {
    console.log(
      `  ${i + 1}. ${item.title} [${item.moodTag} · ${item.formatType}] — ${item.hinglish.length} lines` +
        (item.featured ? " (Pinned)" : ""),
    );
  }

  if (dryRun) {
    console.log("\nDry run completed. Zero database writes performed.");
    return;
  }

  if (!SUPABASE_URL || !ANON_KEY) {
    fail("SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY must be set in .env.");
  }
  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    fail(
      "Set ADMIN_EMAIL and ADMIN_PASSWORD environment variables before running without --dry-run.",
    );
  }

  await ensureAdminViaServiceRole();

  const authRes = await sbFetch(`/auth/v1/token?grant_type=password`, {
    method: "POST",
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  if (!authRes.ok || !authRes.data?.access_token || !authRes.data?.user) {
    fail(
      `Admin sign-in failed (${authRes.status}): ${authRes.data?.msg || authRes.raw}\n` +
        "Make sure you created & confirmed the account in Supabase Dashboard and ran supabase/APPLY_IN_SUPABASE_SQL_EDITOR.sql.",
    );
  }

  const token = authRes.data.access_token;
  const user = authRes.data.user;
  const role = String(user.app_metadata?.role || "").toLowerCase();
  if (role !== "admin") {
    const rpcAdmin = await sbFetch(`/rest/v1/rpc/is_app_admin`, {
      method: "POST",
      token,
      body: {},
    });
    if (!rpcAdmin.ok || rpcAdmin.data !== true) {
      fail(
        `Authenticated as ${ADMIN_EMAIL}, but account lacks admin role. Run supabase/APPLY_IN_SUPABASE_SQL_EDITOR.sql first.`,
      );
    }
  }

  const profile = await resolveAdminProfile(user, token);
  console.log(`Authenticated as @${profile.takhallus} (${profile.shayar_uid})`);

  // Fetch existing poems for duplicate check
  const existingRes = await sbFetch(`/rest/v1/poems?select=id,hinglish_text&limit=500`, { token });
  const existingFingerprints = new Set(
    (Array.isArray(existingRes.data) ? existingRes.data : []).map((p) =>
      String(p.hinglish_text || "")
        .trim()
        .slice(0, 90)
        .toLowerCase(),
    ),
  );

  let createdCount = 0;
  let skippedCount = 0;

  for (const item of batch) {
    const hinglishJoined = item.hinglish.join("\n").trim();
    const fingerprint = hinglishJoined.slice(0, 90).toLowerCase();
    if (existingFingerprints.has(fingerprint)) {
      console.log(`↷ Skipped (already live): ${item.title}`);
      skippedCount += 1;
      continue;
    }

    const cleanTags = Array.from(
      new Set((item.tags || []).map((t) => t.trim().replace(/^#+/, "")).filter(Boolean)),
    );
    const seedWords = item.featured
      ? [FEATURED_MARKER, ...cleanTags.filter((t) => t !== FEATURED_MARKER)]
      : cleanTags;

    const payload = {
      shayar_uid: profile.shayar_uid,
      hinglish_text: hinglishJoined,
      hindi_text: (item.hindi || item.hinglish).join("\n").trim(),
      urdu_text: (item.urdu || item.hinglish).join("\n").trim(),
      english_translation: (item.english || []).join("\n").trim() || null,
      mood_tag: item.moodTag,
      format_type: item.formatType || "Nazm",
      seed_words: seedWords.length ? seedWords : null,
      is_gumnaam: false,
    };

    const insertRes = await sbFetch(`/rest/v1/poems`, {
      method: "POST",
      token,
      headers: { Prefer: "return=representation" },
      body: payload,
    });

    if (!insertRes.ok || !Array.isArray(insertRes.data) || !insertRes.data[0]?.id) {
      fail(`Failed publishing "${item.title}" (${insertRes.status}): ${insertRes.raw}`);
    }

    const poemId = insertRes.data[0].id;
    if (item.featured) {
      await sbFetch(`/rest/v1/rpc/admin_set_poem_priority`, {
        method: "POST",
        token,
        body: {
          p_poem_id: poemId,
          p_featured: true,
          p_priority: item.priority || 100,
        },
      });
    }

    createdCount += 1;
    console.log(`✓ Published "${item.title}" (${poemId})`);
  }

  console.log(`\nDone: ${createdCount} published, ${skippedCount} already live.`);
}

main().catch((err) => {
  if (process.exitCode !== 1) {
    console.error("✖ Publish failed:", err.message || err);
    process.exitCode = 1;
  }
});

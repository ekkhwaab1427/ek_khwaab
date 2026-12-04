import { supabase } from "@/integrations/supabase/client";
import { detectScript } from "./translation.service";
import { createPoem } from "./poems.service";
import { FEATURED_MARKER } from "./feed-cache";
import type { Poem } from "@/data/poems";

export type AdminIdentity = {
  userId: string;
  email: string | null;
  penName: string;
  poetId: string;
};

export type AdminSessionResult = {
  admin: AdminIdentity | null;
  error: string | null;
  unauthenticated: boolean;
};

export type AdminPoem = {
  id: string;
  poet: string;
  poetId: string;
  lines: string[];
  mood: string;
  format: string;
  daad: number;
  createdAt: string;
  featured: boolean;
  isGumnaam: boolean;
};

export type AdminPoet = {
  poetId: string;
  penName: string;
  poems: number;
  daad: number;
  lastPublished: string | null;
  joinedAt: string | null;
};

export type AdminDashboard = {
  totals: {
    poets: number;
    poems: number;
    daad: number;
    comments: number;
    featured: number;
  };
  activity: {
    newPoets7d: number;
    newPoems7d: number;
    newDaad7d: number;
    activePoets7d: number;
  };
  topPoems: AdminPoem[];
  recentPoems: AdminPoem[];
  recentPoets: AdminPoet[];
  topPoets: AdminPoet[];
  source: "rpc" | "tables";
  error: string | null;
};

type AdminPoemRow = {
  id: string;
  shayar_uid: string;
  hinglish_text: string | null;
  hindi_text: string | null;
  urdu_text: string | null;
  english_translation: string | null;
  mood_tag: string | null;
  format_type: string | null;
  daad_count: number | null;
  created_at: string;
  is_gumnaam: boolean;
  seed_words: string[] | null;
  is_featured?: boolean | null;
  priority?: number | null;
};

type AdminPoetRow = {
  shayar_uid: string;
  takhallus: string;
  created_at: string;
};

const EMPTY_DASHBOARD: AdminDashboard = {
  totals: { poets: 0, poems: 0, daad: 0, comments: 0, featured: 0 },
  activity: { newPoets7d: 0, newPoems7d: 0, newDaad7d: 0, activePoets7d: 0 },
  topPoems: [],
  recentPoems: [],
  recentPoets: [],
  topPoets: [],
  source: "tables",
  error: null,
};

function isAdminClaim(user: { app_metadata?: Record<string, unknown> | null }): boolean {
  const meta = user.app_metadata ?? {};
  return (
    String(meta["role"] ?? "").toLowerCase() === "admin" ||
    meta["is_admin"] === true ||
    meta["admin"] === true
  );
}

function isMissingFunction(message?: string | null): boolean {
  return Boolean(
    message &&
    /PGRST202|PGRST205|Could not find the function|Could not find the table|does not exist|schema cache/i.test(
      message,
    ),
  );
}

/**
 * Resolve the signed-in admin. `app_metadata` is the trusted claim, set only
 * from the Supabase dashboard or the service role. The `is_app_admin()` RPC is
 * an optional second path for projects using the `app_admins` table.
 */
export async function getAdminSession(): Promise<AdminSessionResult> {
  try {
    const { data, error } = await supabase.auth.getUser();
    if (error) {
      return { admin: null, error: error.message, unauthenticated: false };
    }
    const user = data.user;
    if (!user) {
      return {
        admin: null,
        error: "Sign in with an editor account to open the desk.",
        unauthenticated: true,
      };
    }

    let allowed = isAdminClaim(user);
    if (!allowed) {
      try {
        const { data: rpcAllowed, error: rpcError } = await supabase.rpc("is_app_admin");
        if (!rpcError && rpcAllowed === true) allowed = true;
      } catch {
        // The admin migration is optional for the UI; the claim above is enough.
      }
    }

    if (!allowed) {
      return {
        admin: null,
        error:
          "This account is signed in but does not have the editor role. Ask the site owner to grant admin access.",
        unauthenticated: false,
      };
    }

    const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
    let penName =
      (typeof meta["takhallus"] === "string" ? meta["takhallus"] : "") ||
      user.email?.split("@")[0]?.replace(/\W/g, "_") ||
      "Musafir";
    let poetId =
      (typeof meta["shayar_uid"] === "string" ? meta["shayar_uid"] : "") ||
      `#EK-${user.id.slice(0, 6).toUpperCase()}`;

    try {
      const { data: rows, error: profileError } = await supabase.rpc("get_my_shayar_profile");
      const profile = !profileError
        ? (rows as { shayar_uid?: string; takhallus?: string }[] | null)?.[0]
        : null;
      if (profile?.shayar_uid && profile.takhallus) {
        penName = profile.takhallus;
        poetId = profile.shayar_uid;
      } else if (!profileError) {
        // The RPC exists but the profile is missing. Keep the metadata fallback;
        // publishing heals the missing profile.
      } else if (!isMissingFunction(profileError.message)) {
        // Fall through to the direct read below.
        throw new Error(profileError.message);
      }
    } catch {
      try {
        const { data: direct } = await supabase
          .from("public_shayars")
          .select("shayar_uid,takhallus")
          .eq("auth_user_id", user.id)
          .maybeSingle();
        if (direct?.shayar_uid && direct.takhallus) {
          penName = direct.takhallus;
          poetId = direct.shayar_uid;
        }
      } catch {
        // The hardened schema blocks auth_user_id; metadata still works.
      }
    }

    return {
      admin: { userId: user.id, email: user.email ?? null, penName, poetId },
      error: null,
      unauthenticated: false,
    };
  } catch (err: unknown) {
    return {
      admin: null,
      error: err instanceof Error ? err.message : "Could not verify admin access.",
      unauthenticated: false,
    };
  }
}

/* ------------------------------ dashboard -------------------------------- */

function linesOf(row: AdminPoemRow): string[] {
  const raw = row.hinglish_text || row.hindi_text || row.urdu_text || row.english_translation || "";
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function isRowFeatured(row: AdminPoemRow): boolean {
  return Boolean(row.is_featured) || Boolean(row.seed_words?.includes(FEATURED_MARKER));
}

function toAdminPoem(row: AdminPoemRow, names: Map<string, string>): AdminPoem {
  return {
    id: row.id,
    poet: row.is_gumnaam ? "Gumnaam_Shayar" : (names.get(row.shayar_uid) ?? row.shayar_uid),
    poetId: row.is_gumnaam ? "EK-GUMNAAM" : row.shayar_uid,
    lines: linesOf(row),
    mood: row.mood_tag || "Unspoken Love",
    format: row.format_type || "Sher",
    daad: row.daad_count ?? 0,
    createdAt: row.created_at,
    featured: isRowFeatured(row),
    isGumnaam: row.is_gumnaam,
  };
}

async function resolvePoetNames(uids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!uids.length) return names;
  try {
    const { data } = await supabase
      .from("public_shayars")
      .select("shayar_uid,takhallus")
      .in("shayar_uid", uids);
    for (const row of (data ?? []) as { shayar_uid: string; takhallus: string }[]) {
      names.set(row.shayar_uid, row.takhallus);
    }
  } catch {
    // Names are decorative; ids are enough.
  }
  return names;
}

async function fetchDashboardFromTables(): Promise<AdminDashboard> {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();

  const [
    poets,
    poems,
    daad,
    comments,
    featured,
    newPoets,
    newPoems,
    newDaad,
    activeRows,
    topRows,
    recentRows,
    recentPoetRows,
    poetRows,
  ] = await Promise.all([
    supabase.from("public_shayars").select("shayar_uid", { count: "exact", head: true }),
    supabase.from("poems").select("id", { count: "exact", head: true }),
    supabase.from("poem_likes").select("id", { count: "exact", head: true }),
    supabase.from("comments").select("id", { count: "exact", head: true }),
    supabase
      .from("poems")
      .select("id", { count: "exact", head: true })
      .contains("seed_words", [FEATURED_MARKER]),
    supabase
      .from("public_shayars")
      .select("shayar_uid", { count: "exact", head: true })
      .gte("created_at", since),
    supabase.from("poems").select("id", { count: "exact", head: true }).gte("created_at", since),
    supabase
      .from("poem_likes")
      .select("id", { count: "exact", head: true })
      .gte("created_at", since),
    supabase.from("poems").select("shayar_uid").gte("created_at", since).limit(1000),
    supabase
      .from("poems")
      .select(
        "id,shayar_uid,hinglish_text,hindi_text,urdu_text,english_translation,mood_tag,format_type,daad_count,created_at,is_gumnaam,seed_words",
      )
      .order("daad_count", { ascending: false })
      .order("created_at", { ascending: false })
      .limit(8),
    supabase
      .from("poems")
      .select(
        "id,shayar_uid,hinglish_text,hindi_text,urdu_text,english_translation,mood_tag,format_type,daad_count,created_at,is_gumnaam,seed_words",
      )
      .order("created_at", { ascending: false })
      .limit(8),
    supabase
      .from("public_shayars")
      .select("shayar_uid,takhallus,created_at")
      .order("created_at", { ascending: false })
      .limit(8),
    supabase.from("poems").select("shayar_uid,daad_count,created_at").limit(1000),
  ]);

  const top = (topRows.data ?? []) as AdminPoemRow[];
  const recent = (recentRows.data ?? []) as AdminPoemRow[];
  const recentPoets = (recentPoetRows.data ?? []) as AdminPoetRow[];
  const allPoetRows = (poetRows.data ?? []) as {
    shayar_uid: string;
    daad_count: number | null;
    created_at: string;
  }[];

  const uids = Array.from(
    new Set([
      ...top.filter((row) => !row.is_gumnaam).map((row) => row.shayar_uid),
      ...recent.filter((row) => !row.is_gumnaam).map((row) => row.shayar_uid),
      ...allPoetRows.map((row) => row.shayar_uid),
    ]),
  );
  const names = await resolvePoetNames(uids);

  const aggregate = new Map<string, AdminPoet>();
  for (const row of allPoetRows) {
    const current = aggregate.get(row.shayar_uid) ?? {
      poetId: row.shayar_uid,
      penName: names.get(row.shayar_uid) ?? row.shayar_uid,
      poems: 0,
      daad: 0,
      lastPublished: null,
      joinedAt: null,
    };
    current.poems += 1;
    current.daad += row.daad_count ?? 0;
    if (!current.lastPublished || row.created_at > current.lastPublished) {
      current.lastPublished = row.created_at;
    }
    aggregate.set(row.shayar_uid, current);
  }

  const activePoets7d = new Set(
    ((activeRows.data ?? []) as { shayar_uid: string }[]).map((row) => row.shayar_uid),
  ).size;

  const errors = [
    poets.error,
    poems.error,
    daad.error,
    comments.error,
    featured.error,
    newPoets.error,
    newPoems.error,
    newDaad.error,
    activeRows.error,
    topRows.error,
    recentRows.error,
    recentPoetRows.error,
    poetRows.error,
  ]
    .map((error) => error?.message)
    .filter((message): message is string => Boolean(message));

  return {
    totals: {
      poets: poets.count ?? 0,
      poems: poems.count ?? 0,
      daad: daad.count ?? 0,
      comments: comments.count ?? 0,
      featured: featured.count ?? 0,
    },
    activity: {
      newPoets7d: newPoets.count ?? 0,
      newPoems7d: newPoems.count ?? 0,
      newDaad7d: newDaad.count ?? 0,
      activePoets7d,
    },
    topPoems: top.map((row) => toAdminPoem(row, names)),
    recentPoems: recent.map((row) => toAdminPoem(row, names)),
    recentPoets: recentPoets.map((row) => ({
      poetId: row.shayar_uid,
      penName: row.takhallus,
      poems: 0,
      daad: 0,
      lastPublished: null,
      joinedAt: row.created_at,
    })),
    topPoets: Array.from(aggregate.values())
      .sort((a, b) => b.daad - a.daad || b.poems - a.poems)
      .slice(0, 8),
    source: "tables",
    error: errors.length ? errors[0]! : null,
  };
}

function numberValue(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function parseDashboard(value: unknown): AdminDashboard {
  const root = (value ?? {}) as Record<string, unknown>;
  const totals = (root["totals"] ?? {}) as Record<string, unknown>;
  const activity = (root["activity"] ?? {}) as Record<string, unknown>;

  const poems = (key: string): AdminPoem[] => {
    const rows = Array.isArray(root[key]) ? (root[key] as Record<string, unknown>[]) : [];
    return rows.map((row) => {
      const rawLines = Array.isArray(row["lines"])
        ? (row["lines"] as unknown[]).map((line) => String(line))
        : String(row["hinglish_text"] ?? "")
            .split("\n")
            .filter(Boolean);
      return {
        id: String(row["id"] ?? ""),
        poet: String(row["poet"] ?? row["takhallus"] ?? "Gumnaam_Shayar"),
        poetId: String(row["poetId"] ?? row["shayar_uid"] ?? "EK-GUMNAAM"),
        lines: rawLines,
        mood: String(row["mood"] ?? row["mood_tag"] ?? "Unspoken Love"),
        format: String(row["format"] ?? row["format_type"] ?? "Sher"),
        daad: numberValue(row["daad"] ?? row["daad_count"]),
        createdAt: String(row["createdAt"] ?? row["created_at"] ?? ""),
        featured: Boolean(row["featured"] ?? row["is_featured"]),
        isGumnaam: Boolean(row["isGumnaam"] ?? row["is_gumnaam"]),
      };
    });
  };

  const poets = (key: string): AdminPoet[] => {
    const rows = Array.isArray(root[key]) ? (root[key] as Record<string, unknown>[]) : [];
    return rows.map((row) => ({
      poetId: String(row["poetId"] ?? row["shayar_uid"] ?? ""),
      penName: String(row["penName"] ?? row["takhallus"] ?? ""),
      poems: numberValue(row["poems"]),
      daad: numberValue(row["daad"]),
      lastPublished: row["lastPublished"]
        ? String(row["lastPublished"])
        : row["last_published"]
          ? String(row["last_published"])
          : null,
      joinedAt: row["joinedAt"]
        ? String(row["joinedAt"])
        : row["created_at"]
          ? String(row["created_at"])
          : null,
    }));
  };

  return {
    totals: {
      poets: numberValue(totals["poets"]),
      poems: numberValue(totals["poems"]),
      daad: numberValue(totals["daad"]),
      comments: numberValue(totals["comments"]),
      featured: numberValue(totals["featured"]),
    },
    activity: {
      newPoets7d: numberValue(activity["newPoets7d"]),
      newPoems7d: numberValue(activity["newPoems7d"]),
      newDaad7d: numberValue(activity["newDaad7d"]),
      activePoets7d: numberValue(activity["activePoets7d"]),
    },
    topPoems: poems("topPoems"),
    recentPoems: poems("recentPoems"),
    recentPoets: poets("recentPoets"),
    topPoets: poets("topPoets"),
    source: "rpc",
    error: null,
  };
}

export async function fetchAdminDashboard(): Promise<AdminDashboard> {
  try {
    const { data, error } = await supabase.rpc("admin_dashboard");
    if (!error && data) return parseDashboard(data);
    if (error && !isMissingFunction(error.message)) {
      return { ...EMPTY_DASHBOARD, error: error.message };
    }
  } catch {
    // Fall through to the direct table aggregation below.
  }

  try {
    return await fetchDashboardFromTables();
  } catch (err: unknown) {
    return {
      ...EMPTY_DASHBOARD,
      error: err instanceof Error ? err.message : "Could not load the dashboard.",
    };
  }
}

/* ------------------------------- actions --------------------------------- */

export type AdminPublishInput = {
  lines: string[];
  moodTag: string;
  formatType: string;
  english?: string[];
  tags?: string[];
  featured: boolean;
};

export async function publishAdminPoem(
  input: AdminPublishInput,
): Promise<{ poem: Poem | null; error: string | null }> {
  const session = await getAdminSession();
  if (!session.admin) {
    return { poem: null, error: session.error || "Admin access required." };
  }

  const lines = input.lines.map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) {
    return { poem: null, error: "A shayari needs at least two lines." };
  }

  const result = await createPoem({
    shayarUid: session.admin.poetId,
    takhallus: session.admin.penName,
    lines,
    sourceScript: detectScript(lines.join("\n")),
    ...(input.english?.length ? { english: input.english } : {}),
    moodTag: input.moodTag,
    formatType: input.formatType,
    ...(input.tags?.length ? { tags: input.tags } : {}),
    featured: input.featured,
  });

  if (result.poem && input.featured) {
    // After the admin migration this pins the row even if the tag marker is
    // stripped. Before it, the RPC is absent and the marker already works.
    try {
      await supabase.rpc("admin_set_poem_priority", {
        p_poem_id: result.poem.id,
        p_featured: true,
        p_priority: 100,
      });
    } catch {
      // Best-effort: publishing itself succeeded.
    }
  }

  return result;
}

export async function setPoemFeatured(
  poemId: string,
  featured: boolean,
): Promise<{ success: boolean; error: string | null }> {
  const session = await getAdminSession();
  if (!session.admin) {
    return { success: false, error: session.error || "Admin access required." };
  }

  try {
    const { error } = await supabase.rpc("admin_set_poem_priority", {
      p_poem_id: poemId,
      p_featured: featured,
      p_priority: featured ? 100 : 0,
    });
    if (error) {
      if (isMissingFunction(error.message)) {
        return {
          success: false,
          error:
            "Pinning another poet's verse needs the admin migration. Apply supabase/migrations/2026120401_admin_desk.sql, then try again.",
        };
      }
      return { success: false, error: error.message };
    }
    return { success: true, error: null };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Could not update the pin.",
    };
  }
}

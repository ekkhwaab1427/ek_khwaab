import { apiFetch } from "@/lib/neon-client";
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
  networkError?: boolean;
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

export type AdminPublishInput = {
  lines: string[];
  moodTag: string;
  formatType: string;
  hinglish?: string[];
  hindi?: string[];
  urdu?: string[];
  english?: string[];
  tags?: string[];
  seedWords?: string[];
  featured: boolean;
};

export type AdminReport = {
  id: string;
  targetType: "poem" | "comment" | "khat";
  targetId: string;
  reason: string;
  status: "pending" | "reviewed" | "removed";
  createdAt: string;
  preview: string | null;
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

function numberValue(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function mapAdminPoemList(rows: unknown[]): AdminPoem[] {
  return rows.map((raw) => {
    const row = (raw ?? {}) as Record<string, unknown>;
    const rawLines = Array.isArray(row["lines"])
      ? (row["lines"] as unknown[]).map((line) => String(line))
      : String(row["hinglish_text"] ?? row["hindi_text"] ?? row["urdu_text"] ?? "")
          .split("\n")
          .filter(Boolean);
    const seedWords = Array.isArray(row["seed_words"])
      ? (row["seed_words"] as unknown[]).map(String)
      : [];
    return {
      id: String(row["id"] ?? ""),
      poet: String(row["poet"] ?? row["takhallus"] ?? "Gumnaam_Shayar"),
      poetId: String(row["poetId"] ?? row["shayar_uid"] ?? "EK-GUMNAAM"),
      lines: rawLines,
      mood: String(row["mood"] ?? row["mood_tag"] ?? "Unspoken Love"),
      format: String(row["format"] ?? row["format_type"] ?? "Sher"),
      daad: numberValue(row["daad"] ?? row["daad_count"]),
      createdAt: String(row["createdAt"] ?? row["created_at"] ?? ""),
      featured:
        Boolean(row["featured"] ?? row["is_featured"]) || seedWords.includes(FEATURED_MARKER),
      isGumnaam: Boolean(row["isGumnaam"] ?? row["is_gumnaam"]),
    };
  });
}

function mapPoetList(raw: unknown): AdminPoet[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    const p = (item ?? {}) as Record<string, unknown>;
    return {
      poetId: String(p["poetId"] ?? ""),
      penName: String(p["penName"] ?? "Shayar"),
      poems: numberValue(p["poems"]),
      daad: numberValue(p["daad"]),
      lastPublished: typeof p["lastPublished"] === "string" ? p["lastPublished"] : null,
      joinedAt: typeof p["joinedAt"] === "string" ? p["joinedAt"] : null,
    };
  });
}

export async function getAdminSession(): Promise<AdminSessionResult> {
  const { data, status, error } = await apiFetch<{ admin?: AdminIdentity }>("/api/admin/session", {
    auth: "required",
  });

  if (status === 401) {
    return {
      admin: null,
      error: "Sign in with an editor account to open the desk.",
      unauthenticated: true,
      networkError: false,
    };
  }
  if (status === 0 || status === 404 || status === 405 || status >= 500) {
    return {
      admin: null,
      error:
        error ||
        "Could not reach the Ek Khwaab API server. Check Render Root Directory (render-api) and /ready status.",
      unauthenticated: false,
      networkError: true,
    };
  }
  if (error || !data?.admin) {
    return {
      admin: null,
      error:
        error ||
        "This account is signed in but does not have the editor role. Ask the site owner to grant admin access.",
      unauthenticated: false,
      networkError: false,
    };
  }
  return { admin: data.admin, error: null, unauthenticated: false, networkError: false };
}

export async function fetchAdminDashboard(): Promise<AdminDashboard> {
  const { data, error } = await apiFetch<{ dashboard?: Record<string, unknown> }>(
    "/api/admin/dashboard",
    { auth: "required" },
  );

  if (error || !data?.dashboard) {
    return { ...EMPTY_DASHBOARD, error: error || "Could not load the dashboard." };
  }

  const d = data.dashboard;
  const totals = (d["totals"] ?? {}) as Record<string, unknown>;
  const activity = (d["activity"] ?? {}) as Record<string, unknown>;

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
    topPoems: Array.isArray(d["topPoems"]) ? mapAdminPoemList(d["topPoems"]) : [],
    recentPoems: Array.isArray(d["recentPoems"]) ? mapAdminPoemList(d["recentPoems"]) : [],
    topPoets: mapPoetList(d["topPoets"]),
    recentPoets: mapPoetList(d["recentPoets"]),
    source: "rpc",
    error: null,
  };
}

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

  return createPoem({
    shayarUid: session.admin.poetId,
    takhallus: session.admin.penName,
    lines,
    sourceScript: detectScript(lines.join("\n")),
    ...(input.hinglish?.length ? { hinglish: input.hinglish } : {}),
    ...(input.hindi?.length ? { hindi: input.hindi } : {}),
    ...(input.urdu?.length ? { urdu: input.urdu } : {}),
    ...(input.english?.length ? { english: input.english } : {}),
    ...(input.seedWords?.length ? { seedWords: input.seedWords } : {}),
    moodTag: input.moodTag,
    formatType: input.formatType,
    ...(input.tags?.length ? { tags: input.tags } : {}),
    featured: input.featured,
  });
}

export async function setPoemFeatured(
  poemId: string,
  featured: boolean,
): Promise<{ success: boolean; error: string | null }> {
  const { error } = await apiFetch(`/api/admin/poems/${encodeURIComponent(poemId)}/priority`, {
    method: "POST",
    auth: "required",
    body: { featured, priority: featured ? 100 : 0 },
  });
  return { success: !error, error };
}

export async function fetchAllAdminPoems(
  search = "",
): Promise<{ poems: AdminPoem[]; error: string | null }> {
  const qs = search.trim() ? `?q=${encodeURIComponent(search.trim())}` : "";
  const { data, error } = await apiFetch<{ poems?: unknown[] }>(`/api/admin/poems${qs}`, {
    auth: "required",
  });
  if (error || !data) {
    return { poems: [], error: error || "Could not load poems." };
  }
  return {
    poems: Array.isArray(data.poems) ? mapAdminPoemList(data.poems) : [],
    error: null,
  };
}

export async function deleteAdminPoem(
  poemId: string,
): Promise<{ success: boolean; error: string | null }> {
  const { error } = await apiFetch(`/api/admin/poems/${encodeURIComponent(poemId)}`, {
    method: "DELETE",
    auth: "required",
  });
  return { success: !error, error };
}

export async function fetchAdminReports(): Promise<{
  reports: AdminReport[];
  error: string | null;
  migrationMissing?: boolean;
}> {
  const { data, error } = await apiFetch<{ reports?: AdminReport[] }>("/api/admin/reports", {
    auth: "required",
  });
  if (error || !data) {
    return { reports: [], error };
  }
  return {
    reports: Array.isArray(data.reports) ? data.reports : [],
    error: null,
  };
}

export async function resolveAdminReport(
  reportId: string,
  status: "reviewed" | "removed",
): Promise<{ success: boolean; error: string | null }> {
  const { error } = await apiFetch(`/api/admin/reports/${encodeURIComponent(reportId)}`, {
    method: "PATCH",
    auth: "required",
    body: { status },
  });
  return { success: !error, error };
}

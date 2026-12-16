import {
  useInfiniteQuery,
  keepPreviousData,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import { supabase } from "@/integrations/supabase/client";
import { POEMS, type Poem, type Script } from "@/data/poems";
import { detectScript } from "./translation.service";

export type FeedCursor = { createdAt: string; id: string };
export type FeedPage = { poems: Poem[]; nextCursor: FeedCursor | null; error: string | null };

const PAGE_SIZE = 20;

/**
 * Admin-published poems carry this marker in `seed_words`, so the feed can
 * lift them above the chronological stream without a schema migration.
 * The database migration adds a real `priority` column for future use; this
 * marker keeps the current production project working today.
 */
export const FEATURED_MARKER = "__ek_featured";
export const FEATURED_TAG = `#${FEATURED_MARKER}`;

export function isFeaturedPoem(poem: Pick<Poem, "tags">): boolean {
  const tags = poem.tags ?? [];
  return (
    tags.includes(FEATURED_TAG) || tags.includes(FEATURED_MARKER) || tags.includes("#featured")
  );
}

/* ------------------------------ cursor codec ----------------------------- */
// base64url so the cursor survives a URL and a React key without escaping.
export function encodeCursor(c: FeedCursor): string {
  const b64 = btoa(JSON.stringify(c));
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeCursor(s: string): FeedCursor | null {
  try {
    const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded));
    if (typeof parsed?.createdAt !== "string" || typeof parsed?.id !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/* -------------------------------- row type ------------------------------- */
export type FeedRow = {
  id: string;
  shayar_uid: string;
  takhallus: string | null;
  hinglish_text: string | null;
  hindi_text: string | null;
  urdu_text: string | null;
  english_translation: string | null;
  mood_tag: string | null;
  format_type: string | null;
  seed_words: string[] | null;
  is_gumnaam: boolean;
  daad_count: number;
  created_at: string;
  /** Present after the admin migration; optional so the base table still works. */
  is_featured?: boolean | null;
  priority?: number | null;
  is_owner: boolean;
  recent_comments:
    { id: string; comment_text: string; created_at: string; takhallus: string | null }[] | null;
};

export type DirectPoemRow = Omit<FeedRow, "takhallus" | "is_owner" | "recent_comments">;

type DirectCommentRow = {
  id: string;
  poem_id: string;
  shayar_uid: string;
  comment_text: string;
  created_at: string;
};

const lines = (v: string | null) => (v ? v.split("\n").filter((l) => l.length > 0) : []);

export function toPoem(row: FeedRow): Poem {
  const hinglish = lines(row.hinglish_text);
  const hindi = lines(row.hindi_text);
  const urdu = lines(row.urdu_text);
  const english = lines(row.english_translation);
  const source = detectScript(row.hinglish_text || row.hindi_text || row.urdu_text || "");

  const seedWords = row.seed_words ?? [];
  const markerFeatured = seedWords.includes(FEATURED_MARKER);
  const displaySeeds = seedWords.filter((word) => word !== FEATURED_MARKER);
  const tagSource = displaySeeds.length
    ? displaySeeds.map((w) => (w.startsWith("#") ? w : `#${w}`))
    : [`#${(row.mood_tag || "Shayari").replace(/\s+/g, "")}`];

  if ((row.is_featured || markerFeatured) && !tagSource.includes("#featured")) {
    tagSource.unshift("#featured");
  }

  return {
    id: row.id,
    takhallus: row.takhallus || "Gumnaam_Shayar",
    shayarUid: row.shayar_uid,
    isOwner: Boolean(row.is_owner),
    format: row.format_type || "Sher",
    mood: row.mood_tag || "Unspoken Love",
    style: "Modern",
    paper: "kora",
    hinglish,
    hindi,
    urdu,
    english,
    sourceLanguage: source,
    translationStatus: {
      hinglish: hinglish.length ? "completed" : "pending",
      hindi: hindi.length ? "completed" : "pending",
      urdu: urdu.length ? "completed" : "pending",
      english: english.length ? "completed" : "pending",
    } as Record<Script, "completed" | "pending">,
    daad: row.daad_count ?? 0,
    muqarrar: 0,
    hashiya: (row.recent_comments ?? []).map((c) => ({
      id: c.id,
      by: c.takhallus || "Reader",
      text: c.comment_text,
    })),
    tags: tagSource,
  };
}

export function poemContentKey(
  poem: Pick<Poem, "hinglish" | "hindi" | "urdu">,
): string {
  const sample =
    poem.hinglish.slice(0, 2).join(" ") ||
    poem.hindi.slice(0, 2).join(" ") ||
    poem.urdu.slice(0, 2).join(" ");
  return sample.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80);
}

/** Featured/admin poems first, then the natural chronological order. */
function sortFeed(poems: Poem[]): Poem[] {
  return poems
    .map((poem, index) => ({ poem, index }))
    .sort(
      (a, b) =>
        Number(isFeaturedPoem(b.poem)) - Number(isFeaturedPoem(a.poem)) || a.index - b.index,
    )
    .map(({ poem }) => poem);
}

function dedupePoems(poems: Poem[]): Poem[] {
  const seen = new Set<string>();
  return poems.filter((poem) => {
    if (seen.has(poem.id)) return false;
    seen.add(poem.id);
    return true;
  });
}

export function mergeSeeds(poems: Poem[]): Poem[] {
  const unique = dedupePoems(poems);
  const ids = new Set(unique.map((p) => p.id));
  const contentKeys = new Set(unique.map(poemContentKey).filter(Boolean));
  const extraSeeds = POEMS.filter(
    (p) => !ids.has(p.id) && !contentKeys.has(poemContentKey(p)),
  );
  return sortFeed([...unique, ...extraSeeds]);
}

/* --------------------------- direct table fallback ------------------------ */
// Production currently has the base `poems` table but not the hardened
// `safe_poems_feed` view or `get_feed_page` RPC. Reading the base table (or the
// view when it exists) means a freshly published poem appears immediately
// instead of the app silently falling back to the bundled seed corpus.
let directSource: "view" | "table" | null = null;
let rpcUnavailable = false;

/**
 * Resolve pen names and the latest comments for rows read from the base table
 * or the view. Names are always looked up by `shayar_uid`, never by
 * `auth_user_id`, so the hardened schema and the legacy one share one path.
 */
export async function hydrateDirectRows(
  pageRows: DirectPoemRow[],
  viewerUid?: string,
): Promise<Poem[]> {
  const authorNames = new Map<string, string>();
  const poemIds = pageRows.map((row) => row.id);
  const uids = Array.from(
    new Set(pageRows.filter((row) => !row.is_gumnaam).map((row) => row.shayar_uid)),
  );

  if (uids.length > 0) {
    try {
      const { data: profiles } = await supabase
        .from("public_shayars")
        .select("shayar_uid,takhallus")
        .in("shayar_uid", uids);
      for (const profile of (profiles ?? []) as { shayar_uid: string; takhallus: string }[]) {
        authorNames.set(profile.shayar_uid, profile.takhallus);
      }
    } catch {
      // A missing profile join must not hide the poem itself.
    }
  }

  // Attach the latest three comments per poem. The hardened schema exposes
  // comments through the RPC, so this is best-effort for the base-table path.
  const commentsByPoem = new Map<string, NonNullable<FeedRow["recent_comments"]>>();
  if (poemIds.length > 0) {
    try {
      const { data: comments } = await supabase
        .from("comments")
        .select("id,poem_id,shayar_uid,comment_text,created_at")
        .in("poem_id", poemIds)
        .order("created_at", { ascending: false });

      const commentRows = (comments ?? []) as DirectCommentRow[];
      const missingUids = Array.from(
        new Set(commentRows.map((c) => c.shayar_uid).filter((uid) => uid && !authorNames.has(uid))),
      );
      if (missingUids.length > 0) {
        const { data: profiles } = await supabase
          .from("public_shayars")
          .select("shayar_uid,takhallus")
          .in("shayar_uid", missingUids);
        for (const profile of (profiles ?? []) as {
          shayar_uid: string;
          takhallus: string;
        }[]) {
          authorNames.set(profile.shayar_uid, profile.takhallus);
        }
      }

      for (const comment of commentRows) {
        const list = commentsByPoem.get(comment.poem_id) ?? [];
        if (list.length >= 3) continue;
        list.push({
          id: comment.id,
          comment_text: comment.comment_text,
          created_at: comment.created_at,
          takhallus: authorNames.get(comment.shayar_uid) ?? null,
        });
        commentsByPoem.set(comment.poem_id, list);
      }
    } catch {
      // Comments are decorative; never fail the feed because of them.
    }
  }

  const feedRows: FeedRow[] = pageRows.map((row) => ({
    ...row,
    shayar_uid: row.is_gumnaam ? "EK-GUMNAAM" : row.shayar_uid,
    takhallus: row.is_gumnaam ? "Gumnaam_Shayar" : (authorNames.get(row.shayar_uid) ?? null),
    is_owner: Boolean(
      viewerUid && viewerUid !== "anon" && !row.is_gumnaam && row.shayar_uid === viewerUid,
    ),
    recent_comments: commentsByPoem.get(row.id) ?? null,
  }));

  return feedRows.map(toPoem);
}

/**
 * Admin-pinned poems must stay above the stream even when they are older than
 * the first chronological page. The marker in `seed_words` works before the
 * admin migration; `is_featured` takes over after it is applied.
 */
async function fetchPinnedPoems(viewerUid?: string): Promise<Poem[]> {
  if (typeof supabase.from !== "function") return [];

  try {
    if (directSource !== "table") {
      const viewRes = await supabase
        .from("safe_poems_feed")
        .select("*")
        .contains("seed_words", [FEATURED_MARKER])
        .order("created_at", { ascending: false })
        .limit(25);
      if (!viewRes.error) {
        directSource = "view";
        return hydrateDirectRows((viewRes.data ?? []) as DirectPoemRow[], viewerUid);
      }
      if (!/PGRST205|Could not find the table|does not exist/i.test(viewRes.error.message)) {
        return [];
      }
    }

    const tableRes = await supabase
      .from("poems")
      .select("*")
      .contains("seed_words", [FEATURED_MARKER])
      .order("created_at", { ascending: false })
      .limit(25);
    if (tableRes.error) return [];
    return hydrateDirectRows((tableRes.data ?? []) as DirectPoemRow[], viewerUid);
  } catch {
    return [];
  }
}

async function fetchDirectFeedPage(
  cursor: FeedCursor | null,
  viewerUid?: string,
): Promise<FeedPage> {
  if (typeof supabase.from !== "function") {
    return { poems: [], nextCursor: null, error: "Feed storage is unavailable." };
  }

  const limit = PAGE_SIZE + 1;
  let rows: DirectPoemRow[] | null = null;
  let errorMessage: string | null = null;

  const readView = async () => {
    let query = supabase
      .from("safe_poems_feed")
      .select("*")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit);
    if (cursor) query = query.lt("created_at", cursor.createdAt);
    return query;
  };

  const readTable = async () => {
    let query = supabase
      .from("poems")
      .select("*")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit);
    if (cursor) query = query.lt("created_at", cursor.createdAt);
    return query;
  };

  try {
    if (directSource !== "table") {
      const viewRes = await readView();
      if (!viewRes.error) {
        directSource = "view";
        rows = (viewRes.data ?? []) as DirectPoemRow[];
      } else if (/PGRST205|Could not find the table|does not exist/i.test(viewRes.error.message)) {
        directSource = "table";
      } else {
        errorMessage = viewRes.error.message;
        directSource = null;
      }
    }

    if (!rows && directSource !== "view") {
      const tableRes = await readTable();
      if (!tableRes.error) {
        directSource = "table";
        rows = (tableRes.data ?? []) as DirectPoemRow[];
      } else {
        errorMessage = tableRes.error.message || errorMessage;
      }
    }
  } catch (err: unknown) {
    errorMessage = err instanceof Error ? err.message : "Feed unavailable";
  }

  if (!rows) {
    return cursor
      ? { poems: [], nextCursor: null, error: errorMessage || "Feed unavailable" }
      : { poems: POEMS, nextCursor: null, error: errorMessage || "Feed unavailable" };
  }

  const hasMore = rows.length > PAGE_SIZE;
  const pageRows = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
  const last = pageRows[pageRows.length - 1];

  return {
    poems: await hydrateDirectRows(pageRows, viewerUid),
    nextCursor: hasMore && last ? { createdAt: last.created_at, id: last.id } : null,
    error: null,
  };
}

/* ------------------------------- fetch page ------------------------------ */
export async function fetchFeedPage(
  cursor: FeedCursor | null,
  viewerUid?: string,
): Promise<FeedPage> {
  let rpcErrorMessage: string | null = null;

  // Prefer the hardened one-query RPC. If it has not been deployed yet, fall
  // through to the base table instead of returning the seed corpus forever.
  if (!rpcUnavailable && typeof supabase.rpc === "function") {
    try {
      const { data, error } = await supabase.rpc("get_feed_page", {
        p_cursor_created_at: cursor?.createdAt ?? null,
        p_cursor_id: cursor?.id ?? null,
        p_mood: null,
        p_limit: PAGE_SIZE + 1,
      });

      if (!error) {
        const rows = (data ?? []) as FeedRow[];
        const hasMore = rows.length > PAGE_SIZE;
        const page = hasMore ? rows.slice(0, PAGE_SIZE) : rows;
        const last = page[page.length - 1];
        let poems = page.map(toPoem);
        if (!cursor) {
          const pinned = await fetchPinnedPoems(viewerUid);
          poems = sortFeed(dedupePoems([...pinned, ...poems]));
        }
        return {
          poems,
          nextCursor: hasMore && last ? { createdAt: last.created_at, id: last.id } : null,
          error: null,
        };
      }

      const message = error.message || "Feed unavailable";
      rpcErrorMessage = message;
      if (/PGRST202|Could not find the function|does not exist/i.test(message)) {
        rpcUnavailable = true;
      }
      console.warn("[feed] RPC unavailable, using the direct table fallback:", message);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Feed unavailable";
      rpcErrorMessage = message;
      rpcUnavailable = true;
      console.warn("[feed] RPC failed, using the direct table fallback:", message);
    }
  }

  const direct = await fetchDirectFeedPage(cursor, viewerUid);
  if (direct.error === "Feed storage is unavailable." && rpcErrorMessage) {
    return cursor
      ? { poems: [], nextCursor: null, error: rpcErrorMessage }
      : { poems: POEMS, nextCursor: null, error: rpcErrorMessage };
  }
  if (!cursor && !direct.error) {
    const pinned = await fetchPinnedPoems(viewerUid);
    return {
      ...direct,
      poems: sortFeed(dedupePoems([...pinned, ...direct.poems])),
    };
  }
  return direct;
}

/* --------------------------------- hooks --------------------------------- */
export function useFeed(scope: string) {
  return useInfiniteQuery({
    queryKey: ["feed", scope],
    queryFn: ({ pageParam }) => fetchFeedPage(pageParam, scope),
    initialPageParam: null as FeedCursor | null,
    getNextPageParam: (last) => last.nextCursor,
    staleTime: 45_000,
    gcTime: 10 * 60_000,
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
    select: (data) => {
      const all = data.pages.flatMap((p) => p.poems);
      return {
        poems: mergeSeeds(all),
        error: data.pages.find((p) => p.error)?.error ?? null,
      };
    },
  });
}

/* ------------------------- cache mutation helpers ------------------------ */
// Needed because the feed is now cached: a delete that only touches the
// Zustand-style store reappears when the user navigates back inside staleTime.

type FeedData = InfiniteData<FeedPage, FeedCursor | null>;

function mapPages(qc: QueryClient, fn: (p: FeedPage, i: number) => FeedPage) {
  qc.setQueriesData<FeedData>({ queryKey: ["feed"] }, (old) =>
    old ? { ...old, pages: old.pages.map(fn) } : old,
  );
}

export function patchFeedPoem(qc: QueryClient, id: string, patch: Partial<Poem>) {
  mapPages(qc, (p) => ({
    ...p,
    poems: p.poems.map((poem) => (poem.id === id ? { ...poem, ...patch } : poem)),
  }));
  qc.setQueriesData<Poem[]>({ queryKey: ["my-poems"] }, (old) =>
    old ? old.map((poem) => (poem.id === id ? { ...poem, ...patch } : poem)) : old,
  );
}

export function removeFeedPoem(qc: QueryClient, id: string) {
  mapPages(qc, (p) => ({ ...p, poems: p.poems.filter((poem) => poem.id !== id) }));
  qc.setQueriesData<Poem[]>({ queryKey: ["my-poems"] }, (old) =>
    old ? old.filter((poem) => poem.id !== id) : old,
  );
}

export function prependFeedPoem(qc: QueryClient, poem: Poem) {
  mapPages(qc, (p, i) =>
    i === 0 ? { ...p, poems: sortFeed([poem, ...p.poems.filter((x) => x.id !== poem.id)]) } : p,
  );
  qc.setQueriesData<Poem[]>({ queryKey: ["my-poems"] }, (old) =>
    old ? [poem, ...old.filter((x) => x.id !== poem.id)] : old,
  );
}

import {
  keepPreviousData,
  useInfiniteQuery,
  type InfiniteData,
  type QueryClient,
} from "@tanstack/react-query";
import { POEMS, type Poem, type TranslationStatus } from "@/data/poems";
import { apiFetch } from "@/lib/neon-client";
import { detectScript } from "./translation.service";

export const PAGE_SIZE = 20;
export type FeedCursor = string | { createdAt: string; id: string };
export type FeedPage = { poems: Poem[]; nextCursor: FeedCursor | null; error: string | null };

/**
 * Editorial pin marker stored inside seed_words so pinned verses appear
 * prominently alongside database is_featured rows.
 */
export const FEATURED_MARKER = "__ek_featured";
export const FEATURED_TAG = `#${FEATURED_MARKER}`;

export function isFeaturedPoem(poem: Pick<Poem, "tags">): boolean {
  return (poem.tags ?? []).some(
    (tag) => tag === FEATURED_TAG || tag === FEATURED_MARKER || tag.toLowerCase() === "#featured",
  );
}

export function encodeCursor(c: { createdAt: string; id: string }): string {
  const json = JSON.stringify(c);
  const bytes = new TextEncoder().encode(json);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function decodeCursor(s: string): { createdAt: string; id: string } | null {
  try {
    const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const p = JSON.parse(new TextDecoder().decode(bytes)) as { createdAt?: unknown; id?: unknown };
    if (typeof p.createdAt === "string" && typeof p.id === "string") {
      return { createdAt: p.createdAt, id: p.id };
    }
  } catch {
    // Malformed URL/cursor parameters return null.
  }
  return null;
}

export type FeedRow = {
  id: string;
  shayar_uid: string;
  takhallus?: string | null;
  hinglish_text: string | null;
  hindi_text: string | null;
  urdu_text: string | null;
  english_translation: string | null;
  mood_tag: string | null;
  format_type: string | null;
  seed_words: string[] | null;
  is_gumnaam: boolean;
  daad_count: number | null;
  created_at: string;
  is_owner?: boolean;
  is_featured?: boolean | null;
  priority?: number | null;
  recent_comments?:
    | { id: string; comment_text: string; created_at: string; takhallus: string | null }[]
    | null;
};

export type DirectPoemRow = Omit<FeedRow, "takhallus" | "is_owner" | "recent_comments">;

const splitLines = (s: string | null | undefined): string[] =>
  s ? s.split("\n").filter(Boolean) : [];

export function toPoem(row: FeedRow): Poem {
  const hinglish = splitLines(row.hinglish_text);
  const hindi = splitLines(row.hindi_text);
  const urdu = splitLines(row.urdu_text);
  const english = splitLines(row.english_translation);
  const raw = hinglish.join("\n") || hindi.join("\n") || urdu.join("\n");
  const src = detectScript(raw);

  const rawSeeds = Array.isArray(row.seed_words) ? row.seed_words : [];
  const markerFeatured = rawSeeds.includes(FEATURED_MARKER);
  const visibleSeeds = rawSeeds.filter((w) => w && w !== FEATURED_MARKER);
  const baseTags = visibleSeeds.length
    ? visibleSeeds.map((w) => (w.startsWith("#") ? w : `#${w}`))
    : [`#${(row.mood_tag || "Shayari").replace(/\s+/g, "")}`];
  const tags =
    (row.is_featured || markerFeatured) && !baseTags.includes("#featured")
      ? ["#featured", ...baseTags]
      : baseTags;

  const done = (present: boolean): TranslationStatus => (present ? "completed" : "pending");

  return {
    id: row.id,
    takhallus: row.is_gumnaam ? "Gumnaam_Shayar" : row.takhallus || "Gumnaam_Shayar",
    ...(row.is_gumnaam ? {} : { shayarUid: row.shayar_uid }),
    isOwner: Boolean(row.is_owner),
    mood: row.mood_tag || "Unspoken Love",
    format: (row.format_type || "Sher") as Poem["format"],
    style: "Modern",
    paper: "kora",
    hinglish,
    hindi,
    urdu,
    english,
    sourceLanguage: src,
    translationStatus: {
      hinglish: src === "hinglish" || Boolean(row.hinglish_text) ? "completed" : "pending",
      hindi: done(Boolean(row.hindi_text)),
      urdu: done(Boolean(row.urdu_text)),
      english: done(Boolean(row.english_translation)),
    },
    daad: row.daad_count ?? 0,
    muqarrar: 0,
    hashiya: (row.recent_comments ?? []).map((c) => ({
      id: c.id,
      by: c.takhallus || "Reader",
      text: c.comment_text,
    })),
    tags,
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

/** Featured/admin poems first, then natural chronological order. */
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

export async function fetchFeedPage(
  cursor: FeedCursor | null,
): Promise<FeedPage> {
  const cursorStr =
    typeof cursor === "string"
      ? cursor
      : cursor
        ? encodeCursor(cursor)
        : "";

  const qs = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (cursorStr) qs.set("cursor", cursorStr);

  const { data, error } = await apiFetch<{ poems?: FeedRow[]; nextCursor?: string | null }>(
    `/api/feed?${qs.toString()}`,
    { auth: "optional" },
  );

  if (error || !data) {
    return cursor
      ? { poems: [], nextCursor: null, error: error || "Feed unavailable" }
      : { poems: POEMS, nextCursor: null, error: error || "Feed unavailable" };
  }

  const rows = Array.isArray(data.poems) ? data.poems : [];
  let poems = rows.map(toPoem);

  if (!cursor) {
    poems = sortFeed(dedupePoems(poems));
  }

  return {
    poems,
    nextCursor: data.nextCursor ?? null,
    error: null,
  };
}

export function useFeed(scope: string) {
  return useInfiniteQuery({
    queryKey: ["feed", scope],
    queryFn: ({ pageParam }) => fetchFeedPage(pageParam),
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

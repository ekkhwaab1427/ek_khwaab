import { POEMS, isLivePoemId, type Poem, type Script, type TranslationStatus } from "@/data/poems";
import { apiFetch } from "@/lib/neon-client";
import { detectScript } from "./translation.service";
import { FEATURED_MARKER, toPoem, type FeedRow } from "./feed-cache";

export type CreatePoemPayload = {
  shayarUid: string;
  takhallus: string;
  lines?: string[];
  sourceScript?: Script;
  hinglish?: string[];
  hindi?: string[];
  urdu?: string[];
  english?: string[];
  moodTag: string;
  formatType?: string;
  seedWords?: string[];
  tags?: string[];
  isGumnaam?: boolean;
  featured?: boolean;
};

export type FetchPoemsOptions = {
  cursor?: string;
  limit?: number;
};

export type FetchPoemsResult = {
  poems: Poem[];
  nextCursor: string | null;
  error: string | null;
};

export type ReportContentPayload = {
  targetType: "poem" | "comment" | "khat";
  targetId: string;
  reason: string;
};

export async function fetchPoems(options: FetchPoemsOptions = {}): Promise<FetchPoemsResult> {
  const limit = options.limit || 20;
  const qs = new URLSearchParams({ limit: String(limit) });
  if (options.cursor) qs.set("cursor", options.cursor);

  const { data, error } = await apiFetch<{ poems?: FeedRow[]; nextCursor?: string | null }>(
    `/api/feed?${qs.toString()}`,
    { auth: "optional" },
  );

  if (error || !data) {
    if (!options.cursor) {
      return { poems: POEMS, nextCursor: null, error: error || "Feed unavailable" };
    }
    return { poems: [], nextCursor: null, error: error || "Feed unavailable" };
  }

  const rows = Array.isArray(data.poems) ? data.poems : [];
  if (rows.length === 0 && !options.cursor) {
    return { poems: POEMS, nextCursor: null, error: null };
  }

  return {
    poems: rows.map(toPoem),
    nextCursor: data.nextCursor ?? null,
    error: null,
  };
}

export async function createPoem(
  payload: CreatePoemPayload,
): Promise<{ poem: Poem | null; error: string | null }> {
  const rawLines =
    payload.lines && payload.lines.length
      ? payload.lines
      : payload.hinglish && payload.hinglish.length
        ? payload.hinglish
        : payload.hindi && payload.hindi.length
          ? payload.hindi
          : payload.urdu && payload.urdu.length
            ? payload.urdu
            : (payload.english ?? []);

  if (rawLines.length === 0) {
    return { poem: null, error: "Verse lines cannot be empty." };
  }

  const sourceScript: Script = payload.sourceScript || detectScript(rawLines.join("\n"));
  const hinglish = payload.hinglish ?? (sourceScript === "hinglish" ? rawLines : rawLines);
  const hindi = payload.hindi ?? (sourceScript === "hindi" ? rawLines : rawLines);
  const urdu = payload.urdu ?? (sourceScript === "urdu" ? rawLines : rawLines);
  const english = payload.english ?? (sourceScript === "english" ? rawLines : []);

  const normalizedSeeds = Array.from(
    new Set(
      [...(payload.seedWords ?? []), ...(payload.tags ?? [])]
        .map((w) => w.trim().replace(/^#+/, ""))
        .filter(Boolean),
    ),
  );
  const seedWords = payload.featured
    ? [FEATURED_MARKER, ...normalizedSeeds.filter((w) => w !== FEATURED_MARKER)]
    : normalizedSeeds;

  const { data, error } = await apiFetch<{ poem?: FeedRow }>("/api/poems", {
    method: "POST",
    auth: "required",
    body: {
      hinglish,
      hindi,
      urdu,
      english,
      moodTag: payload.moodTag,
      formatType: payload.formatType || (rawLines.length === 2 ? "Sher" : "Nazm"),
      seedWords,
      isGumnaam: Boolean(payload.isGumnaam),
      featured: Boolean(payload.featured),
    },
  });

  if (error || !data?.poem) {
    return { poem: null, error: error || "Failed to publish poem." };
  }

  const mapped = toPoem(data.poem);
  const initialStatus: Partial<Record<Script, TranslationStatus>> = {
    hindi: sourceScript === "hindi" || Boolean(payload.hindi?.length) ? "completed" : "pending",
    urdu: sourceScript === "urdu" || Boolean(payload.urdu?.length) ? "completed" : "pending",
    english: sourceScript === "english" || Boolean(payload.english?.length) ? "completed" : "pending",
    hinglish:
      sourceScript === "hinglish" || Boolean(payload.hinglish?.length) ? "completed" : "pending",
  };

  return {
    poem: {
      ...mapped,
      isOwner: true,
      sourceLanguage: sourceScript,
      translationStatus: initialStatus,
    },
    error: null,
  };
}

export async function updatePoemTranslations(
  poemId: string,
  translations: {
    hinglish: string[];
    hindi: string[];
    urdu: string[];
    english: string[];
  },
): Promise<{ success: boolean; error: string | null }> {
  const { error } = await apiFetch(`/api/poems/${encodeURIComponent(poemId)}/translations`, {
    method: "PATCH",
    auth: "required",
    body: translations,
  });
  return { success: !error, error };
}

export async function fetchPoemById(id: string): Promise<Poem | null> {
  if (!isLivePoemId(id)) return null;
  const { data, error } = await apiFetch<{ poem?: FeedRow }>(
    `/api/poems/${encodeURIComponent(id)}`,
    { auth: "optional" },
  );
  if (error || !data?.poem) return null;
  return toPoem(data.poem);
}

export async function fetchPoemComments(
  poemId: string,
): Promise<{ comments: Poem["hashiya"]; error: string | null }> {
  if (!isLivePoemId(poemId)) return { comments: [], error: null };
  const { data, error } = await apiFetch<{ comments?: Poem["hashiya"] }>(
    `/api/poems/${encodeURIComponent(poemId)}/comments`,
    { auth: "none" },
  );
  return {
    comments: Array.isArray(data?.comments) ? data.comments : [],
    error,
  };
}

export async function fetchPoetPoemCount(takhallus: string): Promise<number | null> {
  const { data, error } = await apiFetch<{ count?: number }>(
    `/api/poets/${encodeURIComponent(takhallus)}/count`,
    { auth: "none" },
  );
  if (error || typeof data?.count !== "number") return null;
  return data.count;
}

export async function fetchMySavedPoems(
  _shayarUid: string,
): Promise<{ poems: Poem[]; error: string | null }> {
  const { data, error } = await apiFetch<{ poems?: FeedRow[] }>("/api/me/bookmarks", {
    auth: "required",
  });
  if (error || !data) return { poems: [], error };
  return { poems: (data.poems ?? []).map(toPoem), error: null };
}

export async function fetchMyPoems(
  _shayarUid: string,
): Promise<{ poems: Poem[]; error: string | null }> {
  const { data, error } = await apiFetch<{ poems?: FeedRow[] }>("/api/me/poems", {
    auth: "required",
  });
  if (error || !data) return { poems: [], error };
  return { poems: (data.poems ?? []).map(toPoem), error: null };
}

export async function togglePoemLike(
  poemId: string,
  _shayarUid: string,
  currentlyLiked: boolean,
): Promise<{ success: boolean; liked: boolean; daad?: number; error: string | null }> {
  const { data, error } = await apiFetch<{ liked?: boolean; daad?: number }>(
    `/api/poems/${encodeURIComponent(poemId)}/like`,
    { method: "POST", auth: "required" },
  );
  if (error || !data) {
    return { success: false, liked: currentlyLiked, error };
  }
  return {
    success: true,
    liked: Boolean(data.liked),
    ...(typeof data.daad === "number" ? { daad: data.daad } : {}),
    error: null,
  };
}

export async function togglePoemBookmark(
  poemId: string,
  _shayarUid: string,
  currentlySaved: boolean,
): Promise<{ success: boolean; saved: boolean; error: string | null }> {
  const { data, error } = await apiFetch<{ saved?: boolean }>(
    `/api/poems/${encodeURIComponent(poemId)}/bookmark`,
    { method: "POST", auth: "required" },
  );
  if (error || !data) return { success: false, saved: currentlySaved, error };
  return { success: true, saved: Boolean(data.saved), error: null };
}

export async function addPoemComment(
  poemId: string,
  _shayarUid: string,
  commentText: string,
  _takhallus = "",
): Promise<{
  success: boolean;
  commentId?: string;
  comment: { id: string; by: string; text: string } | null;
  error: string | null;
}> {
  const cleanText = commentText.trim();
  if (!cleanText || cleanText.length > 600) {
    return {
      success: false,
      comment: null,
      error: "Comment must be between 1 and 600 characters.",
    };
  }

  const { data, error } = await apiFetch<{
    comment?: { id: string; by: string; text: string };
  }>(`/api/poems/${encodeURIComponent(poemId)}/comments`, {
    method: "POST",
    auth: "required",
    body: { commentText: cleanText },
  });

  if (error || !data?.comment) {
    return { success: false, comment: null, error: error || "Could not add comment." };
  }
  return {
    success: true,
    commentId: data.comment.id,
    comment: data.comment,
    error: null,
  };
}

export async function deletePoem(
  poemId: string,
  _shayarUid: string,
): Promise<{ success: boolean; error: string | null }> {
  const { error } = await apiFetch(`/api/poems/${encodeURIComponent(poemId)}`, {
    method: "DELETE",
    auth: "required",
  });
  return { success: !error, error };
}

export async function deletePoemComment(
  commentId: string,
  _shayarUid: string,
): Promise<{ success: boolean; error: string | null }> {
  const { error } = await apiFetch(`/api/comments/${encodeURIComponent(commentId)}`, {
    method: "DELETE",
    auth: "required",
  });
  return { success: !error, error };
}

export async function reportContent(
  payload: ReportContentPayload,
): Promise<{ success: boolean; error: string | null }> {
  const reasonClean = payload.reason.trim();
  if (reasonClean.length < 3 || reasonClean.length > 500) {
    return { success: false, error: "Report reason must be between 3 and 500 characters." };
  }

  const { error } = await apiFetch("/api/reports", {
    method: "POST",
    auth: "optional",
    body: {
      targetType: payload.targetType,
      targetId: payload.targetId,
      reason: reasonClean,
    },
  });
  return { success: !error, error };
}

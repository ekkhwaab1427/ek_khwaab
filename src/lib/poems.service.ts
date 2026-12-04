import { supabase } from "@/integrations/supabase/client";
import { POEMS, isLivePoemId, type Poem, type Script, type TranslationStatus } from "@/data/poems";
import { detectScript } from "./translation.service";
import { FEATURED_MARKER, hydrateDirectRows, toPoem, type DirectPoemRow, type FeedRow } from "./feed-cache";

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
  /** Admin-only: place this poem above the chronological feed. */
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

/** PostgREST's "relation/function is not deployed yet" family. */
function isMissingRelationError(message?: string | null): boolean {
  return Boolean(
    message &&
      /PGRST20[25]|Could not find the table|Could not find the function|does not exist|schema cache/i.test(
        message
      )
  );
}

/**
 * Fetch poems from the secure safe_poems_feed view with keyset pagination.
 * Zero leaks of takhallus or shayar_uid for is_gumnaam poems at the database level (Fixes RT-04, RL-02).
 */
export async function fetchPoems(options: FetchPoemsOptions = {}): Promise<FetchPoemsResult> {
  const limit = options.limit || 20;
  try {
    let query = supabase
      .from("safe_poems_feed")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit + 1);

    if (options.cursor) {
      query = query.lt("created_at", options.cursor);
    }

    const { data, error } = await query;

    if (error) {
      console.error("[PoemsService] Database fetch error:", error.message);
      // If error on initial load without cursor, fallback to seeds to maintain experience, but report error
      if (!options.cursor) {
        return { poems: POEMS, nextCursor: null, error: error.message };
      }
      return { poems: [], nextCursor: null, error: error.message };
    }

    if (!data || data.length === 0) {
      if (!options.cursor) {
        return { poems: POEMS, nextCursor: null, error: null };
      }
      return { poems: [], nextCursor: null, error: null };
    }

    const hasMore = data.length > limit;
    const pageRows = hasMore ? data.slice(0, limit) : data;
    const nextCursor = hasMore ? pageRows[pageRows.length - 1]!.created_at : null;

    // Fetch comments for the fetched poems
    const poemIds = pageRows.map((r) => r.id);
    const commentsByPoem: Record<string, { by: string; text: string }[]> = {};

    if (poemIds.length > 0) {
      const { data: commentsData } = await supabase
        .from("comments")
        .select(`
          id,
          poem_id,
          shayar_uid,
          comment_text,
          created_at,
          public_shayars (
            takhallus
          )
        `)
        .in("poem_id", poemIds)
        .order("created_at", { ascending: true });

      if (commentsData) {
        for (const c of commentsData) {
          if (!commentsByPoem[c.poem_id]) {
            commentsByPoem[c.poem_id] = [];
          }
          const authorTakhallus =
            (c.public_shayars as { takhallus?: string } | null)?.takhallus ||
            `Reader_${c.shayar_uid ? c.shayar_uid.replace(/\W/g, "") : "Anon"}`;
          commentsByPoem[c.poem_id]!.push({
            by: authorTakhallus,
            text: c.comment_text,
          });
        }
      }
    }

    // Map DB view rows to Poem domain model
    const dbPoems: Poem[] = pageRows.map((row) => {
      const hinglishLines = row.hinglish_text ? row.hinglish_text.split("\n") : [];
      const hindiLines = row.hindi_text ? row.hindi_text.split("\n") : hinglishLines;
      const urduLines = row.urdu_text ? row.urdu_text.split("\n") : hinglishLines;
      const englishLines = row.english_translation ? row.english_translation.split("\n") : [];

      const rawSeedWords = row.seed_words;
      const seedTags: string[] =
        rawSeedWords && Array.isArray(rawSeedWords) && rawSeedWords.length > 0
          ? rawSeedWords.map((w: string) => (w.startsWith("#") ? w : `#${w}`))
          : [`#${(row.mood_tag || "Shayari").replace(/\s+/g, "")}`];

      return {
        id: row.id,
        takhallus: row.takhallus || "Gumnaam_Shayar",
        shayarUid: row.shayar_uid,
        isOwner: Boolean(row.is_owner),
        format: row.format_type || "Sher",
        mood: row.mood_tag || "Unspoken Love",
        style: "Modern",
        paper: "kora",
        hinglish: hinglishLines,
        hindi: hindiLines,
        urdu: urduLines,
        english: englishLines,
        sourceLanguage: detectScript(row.hinglish_text || row.hindi_text || row.urdu_text || ""),
        translationStatus: {
          hinglish: hinglishLines.length ? "completed" : "pending",
          hindi: hindiLines.length ? "completed" : "pending",
          urdu: urduLines.length ? "completed" : "pending",
          english: englishLines.length ? "completed" : "pending",
        },
        daad: row.daad_count ?? 0,
        muqarrar: 0,
        hashiya: commentsByPoem[row.id] || [],
        tags: seedTags,
      };
    });

    // On initial page without cursor, merge with seed poems to ensure richness
    if (!options.cursor) {
      const existingIds = new Set(dbPoems.map((p) => p.id));
      const extraSeeds = POEMS.filter((p) => !existingIds.has(p.id));
      return { poems: [...dbPoems, ...extraSeeds], nextCursor, error: null };
    }

    return { poems: dbPoems, nextCursor, error: null };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to load poems feed.";
    console.error("[PoemsService] fetchPoems exception:", message);
    if (!options.cursor) {
      return { poems: POEMS, nextCursor: null, error: message };
    }
    return { poems: [], nextCursor: null, error: message };
  }
}

/**
 * Recover the signed-in poet's public profile when the local store is stale or
 * the auth trigger did not provision a row. Returns null when there is no
 * session; a signed-in user can always heal their own public row because the
 * INSERT policy checks auth.uid() = auth_user_id.
 */
async function resolveMyPoetProfile(
  payload: CreatePoemPayload
): Promise<{ shayarUid: string; takhallus: string } | null> {
  try {
    const { data: authData } = await supabase.auth.getUser();
    const authUser = authData?.user;
    if (!authUser) return null;

    const { data: profileRows } = await supabase.rpc("get_my_shayar_profile");
    const rpcProfile = (profileRows as { shayar_uid?: string; takhallus?: string }[] | null)?.[0];
    if (rpcProfile?.shayar_uid && rpcProfile.takhallus) {
      return { shayarUid: rpcProfile.shayar_uid, takhallus: rpcProfile.takhallus };
    }

    const { data: directProfile } = await supabase
      .from("public_shayars")
      .select("shayar_uid,takhallus")
      .eq("auth_user_id", authUser.id)
      .maybeSingle();
    if (directProfile?.shayar_uid && directProfile.takhallus) {
      return { shayarUid: directProfile.shayar_uid, takhallus: directProfile.takhallus };
    }

    const meta = (authUser.user_metadata ?? {}) as Record<string, unknown>;
    const shayarUid =
      payload.shayarUid ||
      (typeof meta["shayar_uid"] === "string" ? meta["shayar_uid"] : "") ||
      `#EK-${authUser.id.slice(0, 6).toUpperCase()}`;
    const takhallus =
      payload.takhallus ||
      (typeof meta["takhallus"] === "string" ? meta["takhallus"] : "") ||
      authUser.email?.split("@")[0]?.replace(/\W/g, "_") ||
      "Musafir";

    // public_shayars.auth_user_id references private_user_vault, so the vault
    // row must exist before the public profile can be healed. Both inserts are
    // allowed by the owner policies and are idempotent.
    await supabase.from("private_user_vault").upsert(
      {
        auth_user_id: authUser.id,
        real_full_name:
          (typeof meta["full_name"] === "string" && meta["full_name"]) || "Anonymous Poet",
        email: authUser.email || `${authUser.id}@ekkhwaab.local`,
      },
      { onConflict: "auth_user_id" }
    );

    const { data: inserted } = await supabase
      .from("public_shayars")
      .insert({
        auth_user_id: authUser.id,
        shayar_uid: shayarUid,
        takhallus,
        takhallus_meaning:
          typeof meta["takhallus_meaning"] === "string" ? meta["takhallus_meaning"] : null,
        vibe_category: typeof meta["vibe_category"] === "string" ? meta["vibe_category"] : null,
      })
      .select("shayar_uid,takhallus")
      .maybeSingle();

    if (inserted?.shayar_uid && inserted.takhallus) {
      return { shayarUid: inserted.shayar_uid, takhallus: inserted.takhallus };
    }

    // A concurrent heal may have won the race; read the row back.
    const { data: raced } = await supabase
      .from("public_shayars")
      .select("shayar_uid,takhallus")
      .eq("auth_user_id", authUser.id)
      .maybeSingle();
    if (raced?.shayar_uid && raced.takhallus) {
      return { shayarUid: raced.shayar_uid, takhallus: raced.takhallus };
    }

    return { shayarUid, takhallus };
  } catch {
    return null;
  }
}

/**
 * Publish a new poem to the database.
 * Returns true server poem or real error (Fixes RT-03). Zero fake fallbacks.
 */
export async function createPoem(
  payload: CreatePoemPayload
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
            : payload.english ?? [];

  if (rawLines.length === 0) {
    return { poem: null, error: "Verse lines cannot be empty." };
  }

  const sourceScript: Script = payload.sourceScript || detectScript(rawLines.join("\n"));

  const hinglishLines = payload.hinglish ?? (sourceScript === "hinglish" ? rawLines : []);
  const hindiLines = payload.hindi ?? (sourceScript === "hindi" ? rawLines : []);
  const urduLines = payload.urdu ?? (sourceScript === "urdu" ? rawLines : []);
  const englishLines = payload.english ?? (sourceScript === "english" ? rawLines : []);

  const hinglishJoined = (hinglishLines.length ? hinglishLines : rawLines).join("\n").trim();
  const hindiJoined = (hindiLines.length ? hindiLines : rawLines).join("\n").trim();
  const urduJoined = (urduLines.length ? urduLines : rawLines).join("\n").trim();
  const englishJoined = englishLines.join("\n").trim();

  const seedWords = payload.featured
    ? [FEATURED_MARKER, ...(payload.seedWords ?? [])]
    : payload.seedWords;

  const initialStatus: Partial<Record<Script, TranslationStatus>> = {
    [sourceScript]: "completed",
    hindi: sourceScript === "hindi" ? "completed" : "pending",
    urdu: sourceScript === "urdu" ? "completed" : "pending",
    english: sourceScript === "english" ? "completed" : "pending",
    hinglish: sourceScript === "hinglish" ? "completed" : "pending",
  };

  try {
    const insertPoem = (shayarUid: string) =>
      supabase
        .from("poems")
        .insert({
          shayar_uid: shayarUid,
          hinglish_text: hinglishJoined,
          hindi_text: hindiJoined,
          urdu_text: urduJoined,
          english_translation: englishJoined || null,
          mood_tag: payload.moodTag,
          format_type: payload.formatType || (rawLines.length === 2 ? "Sher" : "Nazm"),
          seed_words: seedWords && seedWords.length > 0 ? seedWords : null,
          is_gumnaam: payload.isGumnaam || false,
        })
        .select()
        .single();

    let publishedUid = payload.shayarUid;
    let publishedTakhallus = payload.takhallus;
    let { data, error } = await insertPoem(publishedUid);

    // A stale local #EK-ID or a missing auth-trigger profile makes the INSERT
    // policy reject the row. Heal the profile once, then retry with the real
    // server-side ID instead of leaving the user with a silent failure.
    if (
      (error || !data) &&
      /row-level security|violates foreign key|permission denied|not authorized/i.test(
        error?.message ?? ""
      )
    ) {
      const healed = await resolveMyPoetProfile(payload);
      if (healed && healed.shayarUid !== publishedUid) {
        publishedUid = healed.shayarUid;
        publishedTakhallus = healed.takhallus;
        ({ data, error } = await insertPoem(publishedUid));
      }
    }

    if (error || !data) {
      return { poem: null, error: error?.message || "Failed to publish poem." };
    }

    const createdTags = Array.from(
      new Set([
        ...(payload.tags ?? []),
        ...(seedWords ?? [])
          .filter((word) => word !== FEATURED_MARKER)
          .map((w) => (w.startsWith("#") ? w : `#${w}`)),
        ...(payload.featured ? ["#featured"] : []),
      ])
    );

    const createdPoem: Poem = {
      id: data.id,
      takhallus: payload.isGumnaam ? "Gumnaam_Shayar" : publishedTakhallus,
      shayarUid: data.shayar_uid,
      isOwner: true,
      format: data.format_type || "Sher",
      mood: data.mood_tag,
      style: "Modern",
      paper: "kora",
      hinglish: hinglishLines.length ? hinglishLines : rawLines,
      hindi: hindiLines.length ? hindiLines : rawLines,
      urdu: urduLines.length ? urduLines : rawLines,
      english: englishLines,
      sourceLanguage: sourceScript,
      translationStatus: initialStatus,
      daad: data.daad_count ?? 0,
      muqarrar: 0,
      hashiya: [],
      tags: createdTags,
    };

    return { poem: createdPoem, error: null };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to publish poem.";
    return { poem: null, error: message };
  }
}

/**
 * Updates an existing poem's translations in the remote database.
 */
export async function updatePoemTranslations(
  poemId: string,
  translations: {
    hinglish: string[];
    hindi: string[];
    urdu: string[];
    english: string[];
  }
): Promise<{ success: boolean; error: string | null }> {
  try {
    const { error } = await supabase
      .from("poems")
      .update({
        hinglish_text: translations.hinglish.join("\n"),
        hindi_text: translations.hindi.join("\n"),
        urdu_text: translations.urdu.join("\n"),
        english_translation: translations.english.join("\n"),
        updated_at: new Date().toISOString(),
      })
      .eq("id", poemId);

    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true, error: null };
  } catch (err: unknown) {
    return { success: false, error: err instanceof Error ? err.message : "Failed to update translations." };
  }
}

/**
 * Fetch a single published poem by its UUID for the detail page.
 */
export async function fetchPoemById(id: string): Promise<Poem | null> {
  if (!isLivePoemId(id)) return null;
  try {
    const { data, error } = await supabase
      .from("safe_poems_feed")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (!error && data) {
      return toPoem({ ...(data as FeedRow), recent_comments: null });
    }

    if (error && !isMissingRelationError(error.message)) return null;

    // Production may not have the hardened view yet. The base row is enough
    // to render the poem; pen names and comments are attached by the hydrator.
    const fallback = await supabase.from("poems").select("*").eq("id", id).maybeSingle();
    if (fallback.error || !fallback.data) return null;
    const [poem] = await hydrateDirectRows([fallback.data as DirectPoemRow]);
    return poem ?? null;
  } catch {
    return null;
  }
}

/**
 * The full comment thread for a live poem's detail page. The feed RPC only
 * carries the three most recent, so the drawer asks for the whole list once.
 */
export async function fetchPoemComments(
  poemId: string
): Promise<{ comments: Poem["hashiya"]; error: string | null }> {
  if (!isLivePoemId(poemId)) return { comments: [], error: null };
  try {
    const { data, error } = await supabase
      .from("comments")
      .select(`
        id,
        comment_text,
        public_shayars (
          takhallus
        )
      `)
      .eq("poem_id", poemId)
      .order("created_at", { ascending: true });

    if (error) return { comments: [], error: error.message };

    const rows = (data ?? []) as {
      id: string;
      comment_text: string;
      public_shayars: { takhallus?: string } | null;
    }[];

    return {
      comments: rows.map((c) => ({
        id: c.id,
        by: c.public_shayars?.takhallus || "Reader",
        text: c.comment_text,
      })),
      error: null,
    };
  } catch (err: unknown) {
    return {
      comments: [],
      error: err instanceof Error ? err.message : "Could not load comments.",
    };
  }
}

/**
 * A poet's published count, used for the rank badge. Returns null when the
 * feed view is unavailable so the caller can keep its curated fallback.
 */
export async function fetchPoetPoemCount(takhallus: string): Promise<number | null> {
  try {
    const { count, error } = await supabase
      .from("safe_poems_feed")
      .select("id", { count: "exact", head: true })
      .eq("takhallus", takhallus);
    if (!error) return count ?? 0;
    if (!isMissingRelationError(error.message)) return null;

    const { data: profile } = await supabase
      .from("public_shayars")
      .select("shayar_uid")
      .eq("takhallus", takhallus)
      .maybeSingle();
    if (!profile?.shayar_uid) return 0;

    const { count: fallbackCount, error: fallbackError } = await supabase
      .from("poems")
      .select("id", { count: "exact", head: true })
      .eq("shayar_uid", profile.shayar_uid);
    if (fallbackError) return null;
    return fallbackCount ?? 0;
  } catch {
    return null;
  }
}

/**
 * Fetch the signed-in reader's bookmarked poems. Bookmarks are stored as
 * ids, so this joins them back to the public feed view in one extra round trip.
 */
export async function fetchMySavedPoems(
  shayarUid: string
): Promise<{ poems: Poem[]; error: string | null }> {
  try {
    const { data: marks, error: markError } = await supabase
      .from("bookmarks")
      .select("poem_id")
      .eq("shayar_uid", shayarUid);

    if (markError) return { poems: [], error: markError.message };

    const ids = (marks ?? [])
      .map((m) => m.poem_id as string)
      .filter((id): id is string => Boolean(id));
    if (!ids.length) return { poems: [], error: null };

    const { data: rows, error: rowError } = await supabase
      .from("safe_poems_feed")
      .select("*")
      .in("id", ids);

    if (rowError) {
      if (!isMissingRelationError(rowError.message)) {
        return { poems: [], error: rowError.message };
      }
      const { data: baseRows, error: baseError } = await supabase
        .from("poems")
        .select("*")
        .in("id", ids);
      if (baseError) return { poems: [], error: baseError.message };
      return {
        poems: await hydrateDirectRows((baseRows ?? []) as DirectPoemRow[]),
        error: null,
      };
    }

    return {
      poems: (rows ?? []).map((row) =>
        toPoem({ ...(row as FeedRow), recent_comments: null })
      ),
      error: null,
    };
  } catch (err: unknown) {
    return {
      poems: [],
      error: err instanceof Error ? err.message : "Could not load saved poems.",
    };
  }
}

/**
 * Toggle like/daad on a poem in the database.
 * Real error propagation (Fixes RT-03).
 */
export async function togglePoemLike(
  poemId: string,
  shayarUid: string,
  isCurrentlyLiked: boolean
): Promise<{ success: boolean; error: string | null }> {
  try {
    if (isCurrentlyLiked) {
      const { error } = await supabase
        .from("poem_likes")
        .delete()
        .eq("poem_id", poemId)
        .eq("shayar_uid", shayarUid);
      if (error) return { success: false, error: error.message };
      return { success: true, error: null };
    } else {
      const { error } = await supabase
        .from("poem_likes")
        .insert({ poem_id: poemId, shayar_uid: shayarUid });
      if (error) return { success: false, error: error.message };
      return { success: true, error: null };
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Could not toggle like.";
    return { success: false, error: message };
  }
}

/**
 * Toggle bookmark/basta saving for a poem in the database.
 * Real error propagation (Fixes RT-03).
 */
export async function togglePoemBookmark(
  poemId: string,
  shayarUid: string,
  isCurrentlySaved: boolean
): Promise<{ success: boolean; error: string | null }> {
  try {
    if (isCurrentlySaved) {
      const { error } = await supabase
        .from("bookmarks")
        .delete()
        .eq("poem_id", poemId)
        .eq("shayar_uid", shayarUid);
      if (error) return { success: false, error: error.message };
      return { success: true, error: null };
    } else {
      const { error } = await supabase
        .from("bookmarks")
        .insert({ poem_id: poemId, shayar_uid: shayarUid });
      if (error) return { success: false, error: error.message };
      return { success: true, error: null };
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Could not toggle bookmark.";
    return { success: false, error: message };
  }
}

/**
 * Add a comment/hashiya to a poem.
 * Real error propagation (Fixes RT-03).
 */
export async function addPoemComment(
  poemId: string,
  shayarUid: string,
  commentText: string
): Promise<{ success: boolean; commentId?: string | undefined; error: string | null }> {
  const cleanComment = commentText.trim();
  if (!cleanComment || cleanComment.length > 600) {
    return { success: false, error: "Comment must be between 1 and 600 characters." };
  }

  try {
    const { data, error } = await supabase
      .from("comments")
      .insert({
        poem_id: poemId,
        shayar_uid: shayarUid,
        comment_text: cleanComment,
      })
      .select("id")
      .single();

    if (error || !data) {
      return { success: false, error: error?.message || "Failed to post comment." };
    }
    return { success: true, commentId: data.id, error: null };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to post comment.";
    return { success: false, error: message };
  }
}

/**
 * Delete a poem owned by the author.
 * Real error propagation (Fixes RT-03).
 */
export async function deletePoem(
  poemId: string,
  shayarUid: string
): Promise<{ success: boolean; error: string | null }> {
  try {
    const { error } = await supabase
      .from("poems")
      .delete()
      .eq("id", poemId)
      .eq("shayar_uid", shayarUid);

    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true, error: null };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to delete poem.";
    return { success: false, error: message };
  }
}

/**
 * Delete a comment.
 * Real error propagation (Fixes RT-03).
 */
export async function deletePoemComment(
  commentId: string,
  shayarUid: string
): Promise<{ success: boolean; error: string | null }> {
  try {
    const { error } = await supabase
      .from("comments")
      .delete()
      .eq("id", commentId)
      .eq("shayar_uid", shayarUid);

    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true, error: null };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to delete comment.";
    return { success: false, error: message };
  }
}

/**
 * Submit a content report to public.content_reports (Fixes RL-03).
 */
export async function reportContent(
  payload: ReportContentPayload
): Promise<{ success: boolean; error: string | null }> {
  const reasonClean = payload.reason.trim();
  if (reasonClean.length < 3 || reasonClean.length > 500) {
    return { success: false, error: "Report reason must be between 3 and 500 characters." };
  }

  try {
    const { error } = await supabase
      .from("content_reports")
      .insert({
        target_type: payload.targetType,
        target_id: payload.targetId,
        reason: reasonClean,
        status: "pending",
      });

    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true, error: null };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Failed to submit content report.";
    return { success: false, error: message };
  }
}

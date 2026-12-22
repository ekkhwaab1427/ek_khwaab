import { describe, expect, it, vi, beforeEach } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  encodeCursor,
  decodeCursor,
  toPoem,
  isFeaturedPoem,
  poemContentKey,
  mergeSeeds,
  fetchFeedPage,
  patchFeedPoem,
  removeFeedPoem,
  prependFeedPoem,
  type FeedRow,
  type FeedPage,
  type FeedCursor,
} from "@/lib/feed-cache";
import { POEMS, type Poem } from "@/data/poems";

const mockApiFetch = vi.fn();

vi.mock("@/lib/neon-client", () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
  getNeonAuthUrl: () => "https://example.neonauth.test/neondb/auth",
  getApiBaseUrl: () => "https://api.example.test",
  getRoomsWsUrl: () => "",
  getSession: vi.fn().mockResolvedValue(null),
  getAuthJwt: vi.fn().mockResolvedValue(null),
  onAuthStateChange: vi.fn(() => () => {}),
  notifyAuthChange: vi.fn(),
  clearJwtCache: vi.fn(),
  neonAuthRequest: vi.fn(),
}));

describe("feed-cache unit & QueryClient integration", () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
  });

  describe("cursor codec", () => {
    it("round-trips a FeedCursor through base64url", () => {
      const cursor: FeedCursor = {
        createdAt: "2026-11-26T12:34:56.789Z",
        id: "550e8400-e29b-41d4-a716-446655440000",
      };
      const encoded = encodeCursor(cursor);
      expect(encoded).not.toMatch(/[+/=]/);
      expect(decodeCursor(encoded)).toEqual(cursor);
    });

    it("returns null for malformed or incomplete cursors", () => {
      expect(decodeCursor("not-valid-base64!!!")).toBeNull();
      expect(decodeCursor(btoa(JSON.stringify({ id: "only-id" })))).toBeNull();
      expect(decodeCursor(btoa(JSON.stringify({ createdAt: 123, id: "x" })))).toBeNull();
    });
  });

  describe("toPoem()", () => {
    it("maps a FeedRow to a Poem with script detection, tags, and comments", () => {
      const row: FeedRow = {
        id: "550e8400-e29b-41d4-a716-446655440001",
        shayar_uid: "#EK-1042",
        takhallus: "Mirza",
        hinglish_text: "Teri yaad aayi\nDil ro pada",
        hindi_text: "तेरी याद आई\nदिल रो पड़ा",
        urdu_text: null,
        english_translation: "Your memory came\nThe heart wept",
        mood_tag: "Quiet Longing",
        format_type: "Sher",
        seed_words: ["yaad", "#baarish"],
        is_gumnaam: false,
        daad_count: 14,
        created_at: "2026-11-26T00:00:00Z",
        is_owner: true,
        recent_comments: [
          { id: "c1", comment_text: "Wah!", created_at: "2026-11-26T01:00:00Z", takhallus: "Noor" },
          { id: "c2", comment_text: "Khoob", created_at: "2026-11-26T02:00:00Z", takhallus: null },
        ],
      };

      const poem = toPoem(row);
      expect(poem.id).toBe(row.id);
      expect(poem.takhallus).toBe("Mirza");
      expect(poem.isOwner).toBe(true);
      expect(poem.hinglish).toEqual(["Teri yaad aayi", "Dil ro pada"]);
      expect(poem.hindi).toEqual(["तेरी याद आई", "दिल रो पड़ा"]);
      expect(poem.urdu).toEqual([]);
      expect(poem.translationStatus).toEqual({
        hinglish: "completed",
        hindi: "completed",
        urdu: "pending",
        english: "completed",
      });
      expect(poem.tags).toEqual(["#yaad", "#baarish"]);
      expect(poem.hashiya).toEqual([
        { id: "c1", by: "Noor", text: "Wah!" },
        { id: "c2", by: "Reader", text: "Khoob" },
      ]);
    });

    it("falls back to Gumnaam_Shayar and mood tag when optional fields are null", () => {
      const row: FeedRow = {
        id: "p2",
        shayar_uid: "#EK-0001",
        takhallus: null,
        hinglish_text: null,
        hindi_text: null,
        urdu_text: null,
        english_translation: null,
        mood_tag: "Ishq E Haqeeqi",
        format_type: null,
        seed_words: null,
        is_gumnaam: true,
        daad_count: 0,
        created_at: "2026-11-26T00:00:00Z",
        is_owner: false,
        recent_comments: null,
      };

      const poem = toPoem(row);
      expect(poem.takhallus).toBe("Gumnaam_Shayar");
      expect(poem.format).toBe("Sher");
      expect(poem.tags).toEqual(["#IshqEHaqeeqi"]);
    });

    it("turns the admin pin marker into a public #featured tag", () => {
      const row: FeedRow = {
        id: "p3",
        shayar_uid: "#EK-1042",
        takhallus: "Mirza",
        hinglish_text: "Ek khwaab\nAur teri yaad",
        hindi_text: null,
        urdu_text: null,
        english_translation: null,
        mood_tag: "Quiet Longing",
        format_type: "Sher",
        seed_words: ["__ek_featured", "chai"],
        is_gumnaam: false,
        daad_count: 0,
        created_at: "2026-11-26T00:00:00Z",
        is_owner: false,
        recent_comments: null,
      };

      const poem = toPoem(row);
      expect(poem.tags).toEqual(["#featured", "#chai"]);
      expect(poem.tags).not.toContain("#__ek_featured");
      expect(isFeaturedPoem(poem)).toBe(true);
    });
  });

  describe("fetchFeedPage()", () => {
    it("paginates via /api/feed and emits nextCursor", async () => {
      const rows: FeedRow[] = Array.from({ length: 20 }, (_, i) => ({
        id: `id-${i}`,
        shayar_uid: `#EK-${1000 + i}`,
        takhallus: `Poet${i}`,
        hinglish_text: `Line ${i}`,
        hindi_text: null,
        urdu_text: null,
        english_translation: null,
        mood_tag: "Longing",
        format_type: "Sher",
        seed_words: ["chai"],
        is_gumnaam: false,
        daad_count: i,
        created_at: `2026-11-26T00:${String(i).padStart(2, "0")}:00Z`,
        is_owner: false,
        recent_comments: null,
      }));
      const nextCursor = encodeCursor({
        createdAt: rows[19]!.created_at,
        id: "id-19",
      });
      mockApiFetch.mockResolvedValueOnce({
        data: { poems: rows, nextCursor },
        status: 200,
        error: null,
      });

      const page = await fetchFeedPage(null);
      expect(page.error).toBeNull();
      expect(page.poems).toHaveLength(20);
      expect(page.nextCursor).toBe(nextCursor);
    });

    it("falls back to curated POEMS on first-page API error and returns empty on later pages", async () => {
      mockApiFetch.mockResolvedValueOnce({ data: null, status: 503, error: "network down" });
      const first = await fetchFeedPage(null);
      expect(first.error).toBe("network down");
      expect(first.poems).toEqual(POEMS);
      expect(first.nextCursor).toBeNull();

      mockApiFetch.mockResolvedValueOnce({ data: null, status: 504, error: "timeout" });
      const next = await fetchFeedPage({ createdAt: "2026-11-26T00:00:00Z", id: "id-19" });
      expect(next.error).toBe("timeout");
      expect(next.poems).toEqual([]);
      expect(next.nextCursor).toBeNull();
    });
  });

  describe("cache mutation helpers", () => {
    const samplePoem = (id: string, daad = 1): Poem => ({
      ...POEMS[0]!,
      id,
      daad,
    });

    it("patches, prepends, and removes poems across cached pages", () => {
      const qc = new QueryClient();
      const page1: FeedPage = { poems: [samplePoem("a", 2), samplePoem("b", 5)], nextCursor: null, error: null };
      const page2: FeedPage = { poems: [samplePoem("c", 9)], nextCursor: null, error: null };
      qc.setQueryData(["feed", "all"], { pages: [page1, page2], pageParams: [null, null] });

      patchFeedPoem(qc, "b", { daad: 6 });
      prependFeedPoem(qc, samplePoem("new", 0));
      removeFeedPoem(qc, "c");

      const updated = qc.getQueryData<{ pages: FeedPage[] }>(["feed", "all"]);
      expect(updated?.pages[0]!.poems.map((p) => p.id)).toEqual(["new", "a", "b"]);
      expect(updated?.pages[0]!.poems.find((p) => p.id === "b")?.daad).toBe(6);
      expect(updated?.pages[1]!.poems).toEqual([]);
    });
  });

  describe("Lucky & betiii featured collection & content deduplication", () => {
    const CURATED_EIGHT_IDS = [
      "p_aadat",
      "p_intezaar",
      "p_galti_shikayat",
      "p_wo_sirf_mujhe",
      "p_true_words",
      "p_uski_nigahein",
      "p_ruk_jaye",
      "p_tum_aage_badh",
    ];

    it("includes all 8 curated Lucky & betiii shayaris with 4 scripts and #featured tag", () => {
      for (const id of CURATED_EIGHT_IDS) {
        const poem = POEMS.find((p) => p.id === id);
        expect(poem, `Missing poem ${id} in POEMS`).toBeDefined();
        expect(poem!.hinglish.length).toBeGreaterThan(0);
        expect(poem!.hindi.length).toBeGreaterThan(0);
        expect(poem!.urdu.length).toBeGreaterThan(0);
        expect(poem!.english.length).toBeGreaterThan(0);
        expect(isFeaturedPoem(poem!)).toBe(true);
      }
    });

    it("deduplicates live Supabase poems against curated seeds via poemContentKey", () => {
      const aadatSeed = POEMS.find((p) => p.id === "p_aadat")!;
      const liveCopy: Poem = {
        ...aadatSeed,
        id: "550e8400-e29b-41d4-a716-446655449999",
        hinglish: aadatSeed.hinglish.map((line) => `  ${line}  `),
      };
      expect(poemContentKey(liveCopy)).toBe(poemContentKey(aadatSeed));

      const merged = mergeSeeds([liveCopy]);
      const matching = merged.filter((p) => poemContentKey(p) === poemContentKey(aadatSeed));
      expect(matching).toHaveLength(1);
      expect(matching[0]!.id).toBe(liveCopy.id);
      expect(merged.length).toBe(POEMS.length);
      expect(isFeaturedPoem(merged[0]!)).toBe(true);
    });
  });
});

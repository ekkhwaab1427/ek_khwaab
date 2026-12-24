import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveOrProvisionPoetProfile,
  signInWithGoogle,
  updatePublicTakhallus,
} from "@/lib/auth.service";
import { createPoem, fetchMyPoems } from "@/lib/poems.service";
import { deleteAdminPoem, getAdminSession, setPoemFeatured } from "@/lib/admin.service";
import { FEATURED_MARKER } from "@/lib/feed-cache";

const mockApiFetch = vi.fn();
const mockNeonAuthRequest = vi.fn();

vi.mock("@/lib/neon-client", () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
  neonAuthRequest: (...args: unknown[]) => mockNeonAuthRequest(...args),
  getNeonAuthUrl: () => "https://ep-test.neonauth.test/neondb/auth",
  getApiBaseUrl: () => "https://api.ekkhwaab.test",
  getRoomsWsUrl: () => "",
  getSession: vi.fn().mockResolvedValue(null),
  getAuthJwt: vi.fn().mockResolvedValue("jwt-test"),
  onAuthStateChange: vi.fn(() => () => {}),
  notifyAuthChange: vi.fn(),
  clearJwtCache: vi.fn(),
}));

describe("Neon Auth, Poet Profile, Publishing, and Admin Services", () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
    mockNeonAuthRequest.mockReset();
  });

  it("resolveOrProvisionPoetProfile syncs authenticated Neon user with /api/me/sync", async () => {
    mockApiFetch.mockResolvedValueOnce({
      data: {
        profile: {
          userId: "user-123",
          poetId: "#EK-6032",
          penName: "dikshu_14",
          fullName: "Dikshanti",
          isNewProfile: false,
        },
      },
      status: 200,
      error: null,
    });

    const profile = await resolveOrProvisionPoetProfile({
      id: "user-123",
      email: "dikshu@ekkhwaab.in",
      name: "Dikshanti",
    });

    expect(mockApiFetch).toHaveBeenCalledWith(
      "/api/me/sync",
      expect.objectContaining({ method: "POST", auth: "required" }),
    );
    expect(profile).toEqual({
      penName: "dikshu_14",
      poetId: "#EK-6032",
      fullName: "Dikshanti",
      isNewProfile: false,
    });
  });

  it("updatePublicTakhallus updates pen name via PATCH /api/me/takhallus", async () => {
    mockApiFetch.mockResolvedValueOnce({
      data: { ok: true, penName: "Mirza_Naya" },
      status: 200,
      error: null,
    });

    const res = await updatePublicTakhallus("Mirza_Naya");
    expect(res).toEqual({ success: true, penName: "Mirza_Naya", error: null });
  });

  it("createPoem sends custom tags and FEATURED_MARKER to POST /api/poems", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    mockApiFetch.mockImplementationOnce(async (_path: string, opts: { body: Record<string, unknown> }) => {
      capturedBody = opts.body;
      return {
        data: {
          poem: {
            id: "550e8400-e29b-41d4-a716-446655440077",
            shayar_uid: "#EK-6032",
            takhallus: "dikshu_14",
            hinglish_text: "Line one of the nazm\nLine two of the nazm",
            hindi_text: null,
            urdu_text: null,
            english_translation: null,
            mood_tag: "Unspoken Love",
            format_type: "Nazm",
            seed_words: opts.body["seedWords"],
            is_gumnaam: false,
            daad_count: 0,
            created_at: "2026-12-22T00:00:00Z",
            is_featured: true,
          },
        },
        status: 201,
        error: null,
      };
    });

    const res = await createPoem({
      shayarUid: "#EK-6032",
      takhallus: "dikshu_14",
      lines: ["Line one of the nazm", "Line two of the nazm"],
      moodTag: "Unspoken Love",
      formatType: "Nazm",
      seedWords: ["Aadat"],
      tags: ["#Lucky", "betiii", "#Aadat"],
      featured: true,
    });

    expect(res.error).toBeNull();
    expect(res.poem?.tags).toEqual(["#featured", "#Aadat", "#Lucky", "#betiii"]);
    expect(capturedBody).not.toBeNull();
    expect(capturedBody!["seedWords"]).toEqual([FEATURED_MARKER, "Aadat", "Lucky", "betiii"]);
  });

  it("fetchMyPoems maps rows returned by GET /api/me/poems", async () => {
    mockApiFetch.mockResolvedValueOnce({
      data: {
        poems: [
          {
            id: "550e8400-e29b-41d4-a716-446655440011",
            shayar_uid: "#EK-6032",
            takhallus: "dikshu_14",
            hinglish_text: "Pehli line\nDoosri line",
            hindi_text: null,
            urdu_text: null,
            english_translation: null,
            mood_tag: "Late Night Tanhai",
            format_type: "Sher",
            seed_words: ["Lucky"],
            is_gumnaam: false,
            daad_count: 2,
            created_at: "2026-12-16T00:00:00Z",
            is_owner: true,
          },
        ],
      },
      status: 200,
      error: null,
    });

    const res = await fetchMyPoems("#EK-6032");
    expect(res.error).toBeNull();
    expect(res.poems).toHaveLength(1);
    expect(res.poems[0]?.takhallus).toBe("dikshu_14");
    expect(res.poems[0]?.isOwner).toBe(true);
  });

  it("setPoemFeatured and deleteAdminPoem target the protected admin endpoints", async () => {
    mockApiFetch.mockResolvedValue({ data: { ok: true }, status: 200, error: null });

    const pinRes = await setPoemFeatured("550e8400-e29b-41d4-a716-446655440011", true);
    expect(pinRes).toEqual({ success: true, error: null });
    expect(mockApiFetch).toHaveBeenCalledWith(
      "/api/admin/poems/550e8400-e29b-41d4-a716-446655440011/priority",
      expect.objectContaining({ method: "POST", auth: "required" }),
    );

    const delRes = await deleteAdminPoem("550e8400-e29b-41d4-a716-446655440011");
    expect(delRes).toEqual({ success: true, error: null });
    expect(mockApiFetch).toHaveBeenCalledWith(
      "/api/admin/poems/550e8400-e29b-41d4-a716-446655440011",
      expect.objectContaining({ method: "DELETE", auth: "required" }),
    );
  });

  it("signInWithGoogle requests Google OAuth URL with branch callback params", async () => {
    const assignSpy = vi.fn();
    Object.defineProperty(window, "location", {
      writable: true,
      value: { origin: "https://ekkhwaab.in", assign: assignSpy },
    });

    mockNeonAuthRequest.mockResolvedValueOnce({
      ok: true,
      status: 200,
      data: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=abc", redirect: false },
      error: null,
    });

    const res = await signInWithGoogle("/feed");
    expect(res).toEqual({ error: null });
    expect(mockNeonAuthRequest).toHaveBeenCalledWith(
      "/sign-in/social",
      expect.objectContaining({
        method: "POST",
        body: expect.objectContaining({
          provider: "google",
          callbackURL: "https://ekkhwaab.in/auth?mode=signin&oauth=google&next=%2Ffeed",
          newUserCallbackURL: "https://ekkhwaab.in/auth?mode=signup&oauth=google&next=%2Ffeed",
        }),
      }),
    );
    expect(assignSpy).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/v2/auth?state=abc");
  });

  it("getAdminSession separates 401 unauthenticated, CORS/5xx network errors, and 403 role errors", async () => {
    mockApiFetch.mockResolvedValueOnce({ data: null, status: 401, error: "Please sign in" });
    expect(await getAdminSession()).toMatchObject({
      admin: null,
      unauthenticated: true,
      networkError: false,
    });

    mockApiFetch.mockResolvedValueOnce({ data: null, status: 0, error: "Failed to fetch" });
    expect(await getAdminSession()).toMatchObject({
      admin: null,
      unauthenticated: false,
      networkError: true,
    });

    mockApiFetch.mockResolvedValueOnce({
      data: null,
      status: 405,
      error: "Request failed (405)",
    });
    expect(await getAdminSession()).toMatchObject({
      admin: null,
      unauthenticated: false,
      networkError: true,
    });

    mockApiFetch.mockResolvedValueOnce({
      data: null,
      status: 403,
      error: "Forbidden",
    });
    expect(await getAdminSession()).toMatchObject({
      admin: null,
      unauthenticated: false,
      networkError: false,
      error: "Forbidden",
    });
  });
});

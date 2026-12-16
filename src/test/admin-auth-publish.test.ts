import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOrProvisionPoetProfile, updatePublicTakhallus } from "@/lib/auth.service";
import { createPoem, fetchMyPoems } from "@/lib/poems.service";
import { deleteAdminPoem, setPoemFeatured } from "@/lib/admin.service";
import { FEATURED_MARKER } from "@/lib/feed-cache";

const mockGetUser = vi.fn();
const mockUpdateUser = vi.fn();
const mockRpc = vi.fn();
const mockFrom = vi.fn();

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      getUser: (...args: unknown[]) => mockGetUser(...args),
      updateUser: (...args: unknown[]) => mockUpdateUser(...args),
    },
    rpc: (...args: unknown[]) => mockRpc(...args),
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

describe("Auth, Poet Profile, Publishing, and Admin Services", () => {
  beforeEach(() => {
    mockGetUser.mockReset();
    mockUpdateUser.mockReset();
    mockRpc.mockReset();
    mockFrom.mockReset();
    mockUpdateUser.mockResolvedValue({ data: { user: null }, error: null });
  });

  it("resolveOrProvisionPoetProfile falls back to public_shayars when get_my_shayar_profile RPC is missing", async () => {
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: {
        message: "Could not find the function public.get_my_shayar_profile in schema cache",
      },
    });
    const maybeSingle = vi.fn().mockResolvedValueOnce({
      data: { shayar_uid: "#EK-6032", takhallus: "dikshu_14" },
      error: null,
    });
    mockFrom.mockReturnValueOnce({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({ maybeSingle }),
      }),
    });

    const profile = await resolveOrProvisionPoetProfile({
      id: "user-123",
      email: "dikshu@ekkhwaab.in",
      user_metadata: { takhallus: "stale_meta_name" },
    });

    expect(profile).toEqual({ penName: "dikshu_14", poetId: "#EK-6032" });
  });

  it("updatePublicTakhallus falls back to direct public_shayars update when RPC is missing", async () => {
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: "user-123", email: "user@example.com" } },
      error: null,
    });
    mockRpc.mockResolvedValueOnce({
      data: null,
      error: { message: "Could not find the function public.update_my_takhallus" },
    });
    const maybeSingle = vi.fn().mockResolvedValueOnce({
      data: { shayar_uid: "#EK-9001" },
      error: null,
    });
    mockFrom.mockReturnValueOnce({
      update: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({ maybeSingle }),
        }),
      }),
    });

    const res = await updatePublicTakhallus("Mirza_Naya");
    expect(res).toEqual({ success: true, penName: "Mirza_Naya", error: null });
  });

  it("createPoem persists custom tags alongside seedWords into Supabase seed_words", async () => {
    let capturedInsert: Record<string, unknown> | null = null;
    mockFrom.mockReturnValueOnce({
      insert: (row: Record<string, unknown>) => {
        capturedInsert = row;
        return {
          select: () => ({
            single: async () => ({
              data: {
                id: "550e8400-e29b-41d4-a716-446655440077",
                shayar_uid: "#EK-6032",
                format_type: "Nazm",
                mood_tag: "Unspoken Love",
                daad_count: 0,
              },
              error: null,
            }),
          }),
        };
      },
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
    expect(res.poem?.tags).toEqual(["#Aadat", "#Lucky", "#betiii", "#featured"]);
    expect(capturedInsert).not.toBeNull();
    expect(capturedInsert!["seed_words"]).toEqual([FEATURED_MARKER, "Aadat", "Lucky", "betiii"]);
  });

  it("fetchMyPoems falls back cleanly to base poems table when safe_poems_feed is missing", async () => {
    const viewOrder = vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValueOnce({
        data: null,
        error: { message: "Could not find the table 'public.safe_poems_feed' in the schema cache" },
      }),
    });
    const baseOrder = vi.fn().mockReturnValue({
      limit: vi.fn().mockResolvedValueOnce({
        data: [
          {
            id: "550e8400-e29b-41d4-a716-446655440011",
            shayar_uid: "#EK-6032",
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
          },
        ],
        error: null,
      }),
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === "safe_poems_feed") {
        return {
          select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ order: viewOrder }) }),
        };
      }
      if (table === "poems") {
        return {
          select: vi.fn().mockReturnValue({ eq: vi.fn().mockReturnValue({ order: baseOrder }) }),
        };
      }
      if (table === "public_shayars") {
        return {
          select: vi.fn().mockReturnValue({
            in: vi.fn().mockResolvedValueOnce({
              data: [{ shayar_uid: "#EK-6032", takhallus: "dikshu_14" }],
            }),
          }),
        };
      }
      return {
        select: vi.fn().mockReturnValue({
          in: vi.fn().mockReturnValue({ order: vi.fn().mockResolvedValue({ data: [] }) }),
        }),
      };
    });

    const res = await fetchMyPoems("#EK-6032");
    expect(res.error).toBeNull();
    expect(res.poems).toHaveLength(1);
    expect(res.poems[0]?.takhallus).toBe("dikshu_14");
    expect(res.poems[0]?.isOwner).toBe(true);
  });

  it("deleteAdminPoem and setPoemFeatured enforce admin claim and support RPC path", async () => {
    mockGetUser.mockResolvedValue({
      data: {
        user: {
          id: "admin-1",
          email: "dikshanti@ekkhwaab.com",
          app_metadata: { role: "admin" },
          user_metadata: { takhallus: "Dikshanti_Admin" },
        },
      },
      error: null,
    });
    mockRpc.mockImplementation(async (fn: string) => {
      if (fn === "get_my_shayar_profile") {
        return { data: [{ shayar_uid: "#EK-ADM1", takhallus: "Dikshanti_Admin" }], error: null };
      }
      if (fn === "admin_delete_poem" || fn === "admin_set_poem_priority") {
        return { data: true, error: null };
      }
      return { data: null, error: null };
    });

    const pinRes = await setPoemFeatured("550e8400-e29b-41d4-a716-446655440011", true);
    expect(pinRes).toEqual({ success: true, error: null });

    const delRes = await deleteAdminPoem("550e8400-e29b-41d4-a716-446655440011");
    expect(delRes).toEqual({ success: true, error: null });
  });
});

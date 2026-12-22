import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearJwtCache, getSession } from "@/lib/neon-client";

describe("Neon Auth OAuth verifier exchange", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearJwtCache();
    vi.stubEnv("VITE_NEON_AUTH_URL", "https://ep-test.neonauth.test/neondb/auth");
  });

  it("exchanges neon_auth_session_verifier once on /get-session and strips it from URL", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          user: { id: "u-1", email: "poet@ekkhwaab.in", name: "Mirza", emailVerified: true },
          session: { id: "s-1", token: "tok-1" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    window.history.replaceState(
      {},
      "",
      "/auth?mode=signin&oauth=google&neon_auth_session_verifier=verif_123",
    );

    const [s1, s2] = await Promise.all([getSession(), getSession()]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://ep-test.neonauth.test/neondb/auth/get-session?neon_auth_session_verifier=verif_123",
    );
    expect(s1?.user.email).toBe("poet@ekkhwaab.in");
    expect(s2?.user.id).toBe("u-1");
    expect(window.location.search).toBe("?mode=signin&oauth=google");
  });
});

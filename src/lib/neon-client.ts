export type NeonAuthUser = {
  id: string;
  email?: string | null;
  name?: string | null;
  role?: string | null;
  emailVerified?: boolean;
};

export type NeonAuthSession = {
  user: NeonAuthUser;
  session?: {
    id?: string;
    token?: string;
    expiresAt?: string;
  } | null;
};

export type AuthEvent = "SIGNED_IN" | "SIGNED_OUT" | "USER_UPDATED";
type AuthListener = (event: AuthEvent, session: NeonAuthSession | null) => void;

const listeners = new Set<AuthListener>();
let jwtCache: { token: string; expMs: number } | null = null;
let jwtInFlight: Promise<string | null> | null = null;
let sessionCache: { value: NeonAuthSession; at: number } | null = null;
let sessionInFlight: Promise<NeonAuthSession | null> | null = null;

export function getNeonAuthUrl(): string {
  const fromVite =
    typeof import.meta !== "undefined" ? (import.meta.env?.["VITE_NEON_AUTH_URL"] as string | undefined) : undefined;
  const fromProcess =
    typeof process !== "undefined"
      ? process.env["VITE_NEON_AUTH_URL"] || process.env["NEON_AUTH_URL"]
      : undefined;
  return (fromVite || fromProcess || "").trim().replace(/\/+$/, "");
}

export function getApiBaseUrl(): string {
  const fromVite =
    typeof import.meta !== "undefined" ? (import.meta.env?.["VITE_API_BASE_URL"] as string | undefined) : undefined;
  const fromProcess =
    typeof process !== "undefined" ? process.env["VITE_API_BASE_URL"] : undefined;
  return (fromVite || fromProcess || "").trim().replace(/\/+$/, "");
}

export function getRoomsWsUrl(code: string, token: string): string {
  const base = getApiBaseUrl();
  if (!base) return "";
  const wsBase = base.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  const qs = new URLSearchParams({ code, token });
  return `${wsBase}/ws/rooms?${qs.toString()}`;
}

export function clearJwtCache(): void {
  jwtCache = null;
  jwtInFlight = null;
  sessionCache = null;
}

export function onAuthStateChange(listener: AuthListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyAuthChange(event: AuthEvent, session: NeonAuthSession | null): void {
  if (event === "SIGNED_OUT") clearJwtCache();
  for (const listener of listeners) {
    try {
      listener(event, session);
    } catch {
      // listener error must not break siblings
    }
  }
}

function decodeJwtExpMs(token: string): number {
  try {
    const seg = token.split(".")[1];
    if (!seg) return 0;
    const b64 = seg.replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="));
    const parsed = JSON.parse(json) as { exp?: number };
    return typeof parsed.exp === "number" ? parsed.exp * 1000 : Date.now() + 10 * 60_000;
  } catch {
    return Date.now() + 10 * 60_000;
  }
}

export async function neonAuthRequest<T = Record<string, unknown>>(
  path: string,
  options: { method?: "GET" | "POST"; body?: unknown } = {},
): Promise<{ ok: boolean; status: number; data: T | null; error: string | null }> {
  const authUrl = getNeonAuthUrl();
  if (!authUrl) {
    return { ok: false, status: 503, data: null, error: "Authentication service is not configured." };
  }

  try {
    const reqHeaders: Record<string, string> = {};
    if (options.body !== undefined) reqHeaders["Content-Type"] = "application/json";
    const res = await fetch(`${authUrl}${path}`, {
      method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
      credentials: "include",
      ...(Object.keys(reqHeaders).length ? { headers: reqHeaders } : {}),
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });

    const text = await res.text();
    let data: T | null = null;
    if (text) {
      try {
        data = JSON.parse(text) as T;
      } catch {
        data = null;
      }
    }

    const rec = data as Record<string, unknown> | null;
    const errMsg = !res.ok
      ? String(rec?.["message"] || rec?.["error"] || `Authentication error (${res.status})`)
      : null;

    return { ok: res.ok, status: res.status, data, error: errMsg };
  } catch (err: unknown) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: err instanceof Error ? err.message : "Network error reaching authentication server.",
    };
  }
}

function consumeOAuthVerifierFromUrl(): string | null {
  if (typeof window === "undefined" || !window.location?.search) return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const verifier = params.get("neon_auth_session_verifier");
    if (!verifier) return null;
    params.delete("neon_auth_session_verifier");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash || ""}`;
    window.history.replaceState(window.history.state ?? {}, document.title || "", nextUrl);
    return verifier;
  } catch {
    return null;
  }
}

export async function getSession(forceRefresh = false): Promise<NeonAuthSession | null> {
  if (sessionInFlight) return sessionInFlight;

  const verifier = consumeOAuthVerifierFromUrl();
  if (!verifier && !forceRefresh && sessionCache && Date.now() - sessionCache.at < 5_000) {
    return sessionCache.value;
  }

  const path = verifier
    ? `/get-session?neon_auth_session_verifier=${encodeURIComponent(verifier)}`
    : "/get-session";

  const task = (async () => {
    const res = await neonAuthRequest<{ user?: NeonAuthUser; session?: NeonAuthSession["session"] } | null>(
      path,
      { method: "GET" },
    );
    if (!res.ok || !res.data || !res.data.user?.id) {
      sessionCache = null;
      return null;
    }
    const resolved: NeonAuthSession = {
      user: res.data.user,
      session: res.data.session ?? null,
    };
    sessionCache = { value: resolved, at: Date.now() };
    return resolved;
  })().finally(() => {
    if (sessionInFlight === task) sessionInFlight = null;
  });

  sessionInFlight = task;
  return task;
}

export async function getAuthJwt(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && jwtCache && jwtCache.expMs - Date.now() > 45_000) {
    return jwtCache.token;
  }
  if (!forceRefresh && jwtInFlight) return jwtInFlight;

  const task = (async () => {
    const res = await neonAuthRequest<{ token?: string }>("/token", { method: "GET" });
    const token = res.ok && typeof res.data?.token === "string" ? res.data.token : null;
    if (token) {
      jwtCache = { token, expMs: decodeJwtExpMs(token) };
      return token;
    }
    jwtCache = null;
    return null;
  })().finally(() => {
    if (jwtInFlight === task) jwtInFlight = null;
  });

  jwtInFlight = task;
  return task;
}

export async function apiFetch<T = Record<string, unknown>>(
  path: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: unknown;
    auth?: "required" | "optional" | "none";
  } = {},
): Promise<{ data: T | null; status: number; error: string | null }> {
  const base = getApiBaseUrl();
  if (!base) {
    return { data: null, status: 503, error: "Backend API URL (VITE_API_BASE_URL) is not configured." };
  }

  const authMode = options.auth ?? "optional";
  let token: string | null = null;
  if (authMode !== "none") {
    token = await getAuthJwt();
    if (authMode === "required" && !token) {
      return { data: null, status: 401, error: "Please sign in to continue." };
    }
  }

  const send = async (bearer: string | null) => {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (bearer) headers["Authorization"] = `Bearer ${bearer}`;
    return fetch(`${base}${path}`, {
      method: options.method ?? (options.body !== undefined ? "POST" : "GET"),
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  };

  try {
    let res = await send(token);
    if (res.status === 401 && authMode !== "none") {
      clearJwtCache();
      const refreshed = await getAuthJwt(true);
      if (refreshed) res = await send(refreshed);
    }

    const text = await res.text();
    let parsed: T | null = null;
    if (text) {
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        parsed = null;
      }
    }

    const rec = parsed as Record<string, unknown> | null;
    const error = !res.ok
      ? String(rec?.["error"] || rec?.["message"] || `Request failed (${res.status})`)
      : null;

    return { data: parsed, status: res.status, error };
  } catch (err: unknown) {
    return {
      data: null,
      status: 0,
      error: err instanceof Error ? err.message : "Network error reaching Ek Khwaab API.",
    };
  }
}

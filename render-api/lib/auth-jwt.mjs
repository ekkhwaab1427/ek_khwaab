import { createRemoteJWKSet, jwtVerify } from "jose";

const DEFAULT_NEON_AUTH_URL =
  "https://ep-snowy-mode-bij64ht8.neonauth.c-5.ap-southeast-1.aws.neon.tech/neondb/auth";

let cachedJwksUrl = null;
let cachedJwks = null;

export function resolveNeonAuthUrl() {
  return (
    process.env.NEON_AUTH_URL ||
    process.env.VITE_NEON_AUTH_URL ||
    DEFAULT_NEON_AUTH_URL
  ).replace(/\/+$/, "");
}

export function resolveJwksUrl() {
  if (process.env.NEON_JWKS_URL) return process.env.NEON_JWKS_URL.trim();
  return `${resolveNeonAuthUrl()}/.well-known/jwks.json`;
}

function getJwks() {
  const url = resolveJwksUrl();
  if (cachedJwks && cachedJwksUrl === url) return cachedJwks;
  cachedJwksUrl = url;
  cachedJwks = createRemoteJWKSet(new URL(url), {
    cacheMaxAge: 10 * 60 * 1000,
    cooldownDuration: 30 * 1000,
  });
  return cachedJwks;
}

export async function verifyBearerToken(token) {
  if (!token || typeof token !== "string") return null;
  const trimmed = token.trim();
  if (!trimmed || trimmed.split(".").length !== 3) return null;

  const authBase = resolveNeonAuthUrl();
  const expectedIssuer = new URL(authBase).origin;
  const jwks = getJwks();

  const { payload } = await jwtVerify(trimmed, jwks, {
    issuer: expectedIssuer,
  });

  const userId = String(payload.sub || payload.id || "").trim();
  if (!userId) return null;

  return {
    userId,
    email: typeof payload.email === "string" ? payload.email : null,
    name: typeof payload.name === "string" ? payload.name : null,
    emailVerified: Boolean(payload.emailVerified),
  };
}

export function extractBearer(req) {
  const header = req.get("authorization") || req.get("Authorization") || "";
  if (!header.toLowerCase().startsWith("bearer ")) return "";
  return header.slice(7).trim();
}

export async function optionalAuth(req, _res, next) {
  const token = extractBearer(req);
  if (!token) {
    req.authUser = null;
    return next();
  }
  try {
    req.authUser = await verifyBearerToken(token);
  } catch {
    req.authUser = null;
  }
  return next();
}

export async function requireAuth(req, res, next) {
  const token = extractBearer(req);
  if (!token) {
    return res.status(401).json({ error: "Authentication required." });
  }
  try {
    const authUser = await verifyBearerToken(token);
    if (!authUser) {
      return res.status(401).json({ error: "Invalid or expired session token." });
    }
    req.authUser = authUser;
    return next();
  } catch (err) {
    return res.status(401).json({
      error: "Invalid or expired session token.",
      reason: err?.code || "jwt_verify_failed",
    });
  }
}

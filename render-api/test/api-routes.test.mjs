import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { normalizePenName, normalizePoetId } from "../lib/db.mjs";
import { extractBearer, verifyBearerToken } from "../lib/auth-jwt.mjs";
import { createApiRouter } from "../lib/api-routes.mjs";

test("normalizePenName strips @ and converts whitespace/hyphens to underscores", () => {
  assert.equal(normalizePenName("  @Mirza Ghalib  "), "Mirza_Ghalib");
  assert.equal(normalizePenName("Harf-e-Khamosh"), "Harf_e_Khamosh");
});

test("normalizePoetId ensures # prefix and falls back deterministically", () => {
  assert.equal(normalizePoetId("EK-1042"), "#EK-1042");
  assert.equal(normalizePoetId("#EK-1042"), "#EK-1042");
  assert.equal(normalizePoetId("", "abcd1234-0000-0000-0000-000000000000"), "#EK-ABCD12");
});

test("extractBearer returns token only for Bearer schemes", () => {
  const fakeReq = (auth) => ({ get: (h) => (h.toLowerCase() === "authorization" ? auth : "") });
  assert.equal(extractBearer(fakeReq("Bearer abc.def.ghi")), "abc.def.ghi");
  assert.equal(extractBearer(fakeReq("Basic xyz")), "");
  assert.equal(extractBearer(fakeReq("")), "");
});

test("verifyBearerToken rejects malformed or non-3-segment tokens without hitting JWKS", async () => {
  assert.equal(await verifyBearerToken(""), null);
  assert.equal(await verifyBearerToken("not-a-jwt"), null);
  assert.equal(await verifyBearerToken("only.two"), null);
});

test("protected API routes fail closed (401/503) without valid bearer JWT", async () => {
  const prevDb = process.env.DATABASE_URL;
  const prevNeonDb = process.env.NEON_DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://unused:unused@127.0.0.1:5432/unused";

  const app = express();
  app.use(express.json());
  app.use("/api", createApiRouter({ clientKey: () => "127.0.0.1" }));

  const server = app.listen(0);
  const { port } = server.address();
  try {
    const base = `http://127.0.0.1:${port}`;
    const res1 = await fetch(`${base}/api/admin/dashboard`);
    assert.equal(res1.status, 401);

    const res2 = await fetch(`${base}/api/me/sync`, { method: "POST", body: "{}" });
    assert.equal(res2.status, 401);

    const res3 = await fetch(`${base}/api/poems`, { method: "POST", body: "{}" });
    assert.equal(res3.status, 401);

    const res4 = await fetch(`${base}/api/khats`, { method: "POST", body: "{}" });
    assert.equal(res4.status, 401);
  } finally {
    server.close();
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevNeonDb === undefined) delete process.env.NEON_DATABASE_URL;
    else process.env.NEON_DATABASE_URL = prevNeonDb;
  }
});

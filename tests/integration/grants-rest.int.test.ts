import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, mcpGrants } from "../../drizzle/schema.js";
import { McpAuthError, type McpTokenVerifier } from "../../src/mcp/types.js";
import { resolveGrant } from "../../src/mcp/grants.js";
import { closeDb, makeUser, resetDb, startApp, testAuthStub, withEnv } from "./helpers.js";

const RESOURCE = "https://api.example.test/mcp";
const ON = { MCP_ENABLED: true, MCP_RESOURCE_URL: RESOURCE, MCP_ALLOWED_USERS: undefined };
const CIMD = "https://claude.ai/oauth/client";
const MESSAGE =
  "This app was disconnected from your Cortinho account. To use it again, open Cortinho → Settings → Connected apps and choose Allow again.";

// "Bearer good-<clerkId>@<iatMs>" -> token for that Clerk user issued at iatMs (default: now).
const verifier: McpTokenVerifier = async (auth) => {
  const m = /^Bearer good-([^@]+)(?:@(\d+))?$/.exec(auth ?? "");
  if (!m) throw new McpAuthError("invalid", "invalid");
  return { clerkUserId: m[1], clientId: CIMD, issuedAt: m[2] ? new Date(Number(m[2])) : new Date() };
};

let app: Awaited<ReturnType<typeof startApp>>;
before(async () => {
  await resetDb();
  app = await startApp({ restAuthStub: testAuthStub, mcpVerifier: verifier });
});
after(async () => {
  await app.close();
  await resetDb();
  await closeDb();
});

const call = (userId: number, path: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${app.url}/api/v1${path}`, {
    method: init.method ?? "GET",
    headers: { "x-test-user": String(userId), "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
const data = async (res: Response) => ((await res.json()) as any).data;

const mcp = (u: { clerkId: string }, iat?: number) =>
  fetch(`${app.url}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer good-${u.clerkId}${iat === undefined ? "" : `@${iat}`}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

const connect = async (u: { id: number; clerkId: string }) => {
  const res = await withEnv(ON, () => mcp(u));
  assert.equal(res.status, 200);
  return (await db.select().from(mcpGrants).where(eq(mcpGrants.userId, u.id)))[0];
};

test("lists only own grants, serialised", async () => {
  const a = await makeUser();
  const b = await makeUser();
  await connect(a);
  await resolveGrant(b.id, { clerkUserId: b.clerkId, clientId: "dcr-secret-id", issuedAt: new Date() }, async () => ({
    name: "Cursor", verifiedDomain: null, redirectDomain: "cursor.com",
  }));
  const listA = await data(await call(a.id, "/mcp/grants"));
  assert.equal(listA.length, 1);
  assert.deepEqual(Object.keys(listA[0]).sort(), [
    "clientId", "clientName", "clientRedirectDomain", "clientVerifiedDomain", "createdAt", "id",
    "lastUsedAt", "permissions", "revokedAt", "status",
  ]);
  assert.equal(listA[0].clientId, CIMD);
  const listB = await data(await call(b.id, "/mcp/grants"));
  assert.equal(listB.length, 1);
  assert.equal(listB[0].clientId, null, "DCR client id is not exposed");
  assert.equal(listB[0].clientName, "Cursor");
});

test("PATCH updates permissions; another user's grant is 404", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const g = await connect(a);
  assert.equal((await call(b.id, `/mcp/grants/${g.id}`, { method: "PATCH", body: { permissions: ["read"] } })).status, 404);
  const ok = await call(a.id, `/mcp/grants/${g.id}`, { method: "PATCH", body: { permissions: ["write", "delete"] } });
  assert.equal(ok.status, 200);
  assert.deepEqual((await data(ok)).permissions, ["read", "write", "delete"]);
});

test("PATCH with an unknown permission or bad id is 400", async () => {
  const a = await makeUser();
  const g = await connect(a);
  for (const body of [{ permissions: ["admin"] }, { permissions: "read" }, {}, { permissions: ["read", "write", "delete", "lookups", "read"] }]) {
    const res = await call(a.id, `/mcp/grants/${g.id}`, { method: "PATCH", body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(((await res.json()) as any).error.code, "VALIDATION_ERROR");
  }
  assert.equal((await call(a.id, "/mcp/grants/abc", { method: "DELETE" })).status, 400);
  assert.equal((await call(a.id, "/mcp/grants/0/restore", { method: "POST" })).status, 400);
  assert.equal((await call(a.id, "/mcp/grants/99999999", { method: "DELETE" })).status, 404);
});

test("revoke via REST blocks the next MCP call", async () => {
  const u = await makeUser();
  const g = await connect(u);
  const before = Date.now() - 60_000;
  const res = await call(u.id, `/mcp/grants/${g.id}`, { method: "DELETE" });
  assert.equal(res.status, 200);
  assert.deepEqual(await data(res), { revoked: true });
  await withEnv(ON, async () => {
    for (const iat of [before, Date.now() + 5_000]) {
      const r = await mcp(u, iat);
      assert.equal(r.status, 403);
      assert.equal(r.headers.get("www-authenticate"), null);
      const body = (await r.json()) as any;
      assert.deepEqual(body, { jsonrpc: "2.0", error: { code: -32001, message: MESSAGE }, id: null });
    }
  });
  assert.equal((await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id)))[0].status, "revoked");
  assert.equal((await data(await call(u.id, "/mcp/grants")))[0].status, "revoked");
});

test("restore via REST", async () => {
  const u = await makeUser();
  const g = await connect(u);
  await call(u.id, `/mcp/grants/${g.id}`, { method: "PATCH", body: { permissions: [] } });
  const old = Date.now() - 60_000;
  await call(u.id, `/mcp/grants/${g.id}`, { method: "DELETE" });
  const res = await call(u.id, `/mcp/grants/${g.id}/restore`, { method: "POST" });
  assert.equal(res.status, 200);
  const restored = await data(res);
  assert.equal(restored.status, "active");
  assert.equal(restored.revokedAt, null);
  assert.deepEqual(restored.permissions, ["read"]);
  assert.equal((await call(u.id, `/mcp/grants/${g.id}/restore`, { method: "POST" })).status, 200, "idempotent");
  await withEnv(ON, async () => {
    const stale = await mcp(u, old);
    assert.equal(stale.status, 401);
    assert.match(stale.headers.get("www-authenticate") ?? "", /^Bearer resource_metadata=.*, error="invalid_token"$/);
    assert.equal((await mcp(u, Date.now() + 5_000)).status, 200);
  });
  assert.deepEqual((await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id)))[0].permissions, ["read"]);
});

test("restore another user's grant is 404", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const g = await connect(a);
  await call(a.id, `/mcp/grants/${g.id}`, { method: "DELETE" });
  assert.equal((await call(b.id, `/mcp/grants/${g.id}/restore`, { method: "POST" })).status, 404);
  assert.equal((await call(b.id, `/mcp/grants/${g.id}`, { method: "DELETE" })).status, 404);
  assert.equal((await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id)))[0].status, "revoked");
});

test("a blocked call does not bump last_used_at", async () => {
  const u = await makeUser();
  const g = await connect(u);
  await call(u.id, `/mcp/grants/${g.id}`, { method: "DELETE" });
  await withEnv(ON, () => mcp(u, Date.now() + 5_000));
  assert.equal((await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id)))[0].lastUsedAt, null);
});

test("info reports disabled for users outside the allowlist", async () => {
  const a = await makeUser();
  const b = await makeUser();
  await withEnv({ ...ON, MCP_ALLOWED_USERS: `${a.id}` }, async () => {
    assert.deepEqual(await data(await call(a.id, "/mcp/info")), { enabled: true, url: RESOURCE });
    assert.deepEqual(await data(await call(b.id, "/mcp/info")), { enabled: false, url: null });
  });
  await withEnv(ON, async () => {
    assert.deepEqual(await data(await call(b.id, "/mcp/info")), { enabled: true, url: RESOURCE });
  });
  await withEnv({ ...ON, MCP_ENABLED: false }, async () => {
    assert.deepEqual(await data(await call(a.id, "/mcp/info")), { enabled: false, url: null });
  });
});

test("revoked grant calling a write tool is 403 with no challenge and writes nothing", async () => {
  const u = await makeUser();
  const g = await connect(u);
  await call(u.id, `/mcp/grants/${g.id}`, { method: "DELETE" });
  await withEnv(ON, async () => {
    const res = await fetch(`${app.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer good-${u.clerkId}@${Date.now() + 5_000}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "create_card", arguments: { name: "Blocked Charizard" } },
      }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("www-authenticate"), null);
  });
  assert.equal((await db.select().from(cards).where(eq(cards.userId, u.id))).length, 0);
  assert.equal((await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id)))[0].status, "revoked");
});

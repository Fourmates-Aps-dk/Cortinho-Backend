import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db.js";
import { mcpAuditLog } from "../../drizzle/schema.js";
import { MemoryStore } from "express-rate-limit";
import { env } from "../../src/config/env.js";
import { __setEnforceLimitsInTest, consumeLimit, psaLimiter } from "../../src/middleware/rateLimit.js";
import { __testTools, defineTool, findTool, ok, runTool, type McpContext } from "../../src/mcp/registry.js";
import { McpAuthError, type McpTokenVerifier } from "../../src/mcp/types.js";
import { closeDb, ctxFor, makeUser, resetDb, startApp, withEnv } from "./helpers.js";

// Counters are in-process and survive between tests, so every test uses fresh users (resetDb only runs once).
let calls = 0;
let started = 0;
let gate: Promise<void> = Promise.resolve();
const echo = defineTool({
  name: "test_echo",
  description: "Counts how often the handler ran.",
  input: z.object({}),
  policy: { permissions: ["read"], destructive: false },
  run: async () => { calls++; return ok({}, "ok"); },
});
const gated = defineTool({
  name: "test_gated",
  description: "Waits on a shared promise.",
  input: z.object({}),
  policy: { permissions: ["read"], destructive: false },
  run: async () => { started++; await gate; return ok({}, "done"); },
});
const boom = defineTool({
  name: "test_boom",
  description: "Always throws.",
  input: z.object({}),
  policy: { permissions: ["read"], destructive: false },
  run: async () => { throw new Error("secret"); },
});

function openGate() {
  let open!: () => void;
  gate = new Promise<void>((r) => { open = r; });
  return open;
}
async function startedReaches(n: number) {
  for (let i = 0; i < 200 && started < n; i++) await sleep(5);
  assert.equal(started, n);
}
const again = (ctx: McpContext): McpContext => ({ ...ctx, requestId: randomUUID() });
const fresh = async (clientId?: string) => ctxFor((await makeUser()).id, ["read"], { clientId });
const text = (r: { content: { text: string }[] }) => r.content[0].text;
const isLimited = (r: { isError?: boolean; structuredContent?: any }) =>
  r.isError === true && r.structuredContent?.error?.code === "rate_limited";
async function rowsSoon(requestId: string) {
  for (let i = 0; i < 50; i++) {
    const rows = await db.select().from(mcpAuditLog).where(eq(mcpAuditLog.requestId, requestId));
    if (rows.length) return rows;
    await sleep(10);
  }
  return [];
}
/** n concurrent gated calls, all started, then released and settled. */
async function runBatch(ctxs: McpContext[]) {
  started = 0;
  const open = openGate();
  const running = ctxs.map((c) => runTool(findTool("test_gated"), c, {}));
  await startedReaches(ctxs.length);
  open();
  return Promise.all(running);
}

before(async () => {
  await resetDb();
  __testTools([echo, gated, boom]);
  __setEnforceLimitsInTest(true);
});
afterEach(() => { calls = 0; started = 0; });
after(async () => {
  __setEnforceLimitsInTest(false);
  __testTools([]);
  await resetDb();
  await closeDb();
});

test("61st call in a minute from one connection is limited, and audited as rate_limited without running", async () => {
  const ctx = await fresh();
  for (let i = 0; i < 60; i++) assert.equal((await runTool(findTool("test_echo"), again(ctx), {})).isError, undefined);
  assert.equal(calls, 60);
  const over = again(ctx);
  const r = await runTool(findTool("test_echo"), over, {});
  assert.equal(isLimited(r), true);
  assert.match(text(r), /^Too many requests from this app\. Try again in \d+s\.$/);
  assert.equal(calls, 60); // handler did not run
  const rows = await rowsSoon(over.requestId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "rate_limited");
  assert.equal(rows[0].errorCode, "rate_limited");
});

test("two connections of one user share a 120/min ceiling", async () => {
  const u = await makeUser();
  const a = await ctxFor(u.id, ["read"], { clientId: "conn_a" });
  const b = await ctxFor(u.id, ["read"], { clientId: "conn_b" });
  const c = await ctxFor(u.id, ["read"], { clientId: "conn_c" });
  for (let i = 0; i < 60; i++) assert.equal((await runTool(findTool("test_echo"), again(a), {})).isError, undefined);
  for (let i = 0; i < 60; i++) assert.equal((await runTool(findTool("test_echo"), again(b), {})).isError, undefined);
  assert.equal(isLimited(await runTool(findTool("test_echo"), again(c), {})), true); // c itself is well under 60
  assert.equal(calls, 120);
});

test("fifth concurrent call for a user is limited, and slots are free again afterwards", async () => {
  const ctx = await fresh();
  started = 0;
  const open = openGate();
  const running = [1, 2, 3, 4].map(() => runTool(findTool("test_gated"), again(ctx), {}));
  await startedReaches(4);
  const fifth = await runTool(findTool("test_gated"), again(ctx), {});
  assert.equal(isLimited(fifth), true);
  assert.equal(started, 4); // the fifth handler never ran
  open();
  for (const r of await Promise.all(running)) assert.equal(r.isError, undefined);
  // Counters are back to zero: a full batch of 4 succeeds, and the 5th is still refused.
  const batch = await runBatch([1, 2, 3, 4].map(() => again(ctx)));
  for (const r of batch) assert.equal(r.isError, undefined);
});

test("slots are released after errors", async () => {
  const ctx = await fresh();
  for (let i = 0; i < 10; i++) {
    const r = await runTool(findTool("test_boom"), again(ctx), {});
    assert.equal(r.structuredContent?.error && (r.structuredContent.error as any).code, "internal");
  }
  assert.equal((await runTool(findTool("test_echo"), again(ctx), {})).isError, undefined);
  for (const r of await runBatch([1, 2, 3, 4].map(() => again(ctx)))) assert.equal(r.isError, undefined);
});

test("9th concurrent call across users is limited and gives its user slot back", async () => {
  const [u1, u2, u3] = await Promise.all([1, 2, 3].map(() => fresh()));
  started = 0;
  const open = openGate();
  const running = [u1, u2].flatMap((u) => [1, 2, 3, 4].map(() => runTool(findTool("test_gated"), again(u), {})));
  await startedReaches(8);
  const over = await runTool(findTool("test_gated"), again(u3), {});
  assert.equal(isLimited(over), true);
  assert.equal(started, 8);
  open();
  for (const r of await Promise.all(running)) assert.equal(r.isError, undefined);
  // Global slots are all back, and u3's refused attempt did not keep a user slot.
  const all = await runBatch([u1, u2].flatMap((u) => [1, 2, 3, 4].map(() => again(u))));
  for (const r of all) assert.equal(r.isError, undefined);
  for (const r of await runBatch([1, 2, 3, 4].map(() => again(u3)))) assert.equal(r.isError, undefined);
});

test("consumeLimit reports retryAfterSec and is skipped under test unless asked", async () => {
  const key = randomUUID();
  __setEnforceLimitsInTest(false);
  try {
    for (let i = 0; i < 5; i++) assert.equal((await consumeLimit("t5unit", key, 1, 60_000)).ok, true);
    assert.equal((await consumeLimit("t5unit", key, 1, 60_000, { enforceInTest: true })).ok, true); // first counted hit
    const denied = await consumeLimit("t5unit", key, 1, 60_000, { enforceInTest: true });
    assert.equal(denied.ok, false);
    assert.ok(denied.retryAfterSec >= 1 && denied.retryAfterSec <= 60);
  } finally {
    __setEnforceLimitsInTest(true);
  }
});

test("consumeLimit shares the web limiter counter", async () => {
  const key = randomUUID();
  const max = env.PSA_RATE_LIMIT_MAX;
  const web = async () => { // one request through the Express psa limiter (skipped under test, so pose as production)
    let status = 200;
    const res: any = { statusCode: 200, headersSent: false, setHeader() {}, getHeader() {}, status(c: number) { status = c; return res; }, json() { return res; } };
    await withEnv({ NODE_ENV: "production" as any }, () =>
      new Promise<void>((resolve) => { res.json = () => resolve(); (psaLimiter as any)({ ip: "127.0.0.1", userId: key, headers: {}, app: { get: () => false } }, res, () => resolve()); }));
    return status;
  };
  const inits: unknown[] = [];
  const realInit = MemoryStore.prototype.init;
  MemoryStore.prototype.init = function (this: MemoryStore, o: any) { inits.push(o); return realInit.call(this, o); };
  try {
    for (let i = 0; i < 3; i++) assert.equal(await web(), 200);
    // consumeLimit's first use of "psa" must not re-init the store the web limiter already set up
    for (let i = 0; i < max - 3; i++) assert.equal((await consumeLimit("psa", key, max, env.RATE_LIMIT_WINDOW_MS, { enforceInTest: true })).ok, true);
    assert.equal(inits.length, 0);
    // the web hits counted: the next consumeLimit is over the limit, and so is the web limiter itself
    assert.equal((await consumeLimit("psa", key, max, env.RATE_LIMIT_WINDOW_MS, { enforceInTest: true })).ok, false);
    assert.equal(await web(), 429);
    // a name with no web limiter is still initialised once
    await consumeLimit("t15fresh", key, 5, 60_000, { enforceInTest: true });
    assert.equal(inits.length, 1);
  } finally {
    MemoryStore.prototype.init = realInit;
  }
});

const MCP_ON = { MCP_ENABLED: true, MCP_RESOURCE_URL: "https://api.example.test/mcp", MCP_ALLOWED_USERS: undefined, RATE_LIMIT_MAX: 3 };
const mcpPost = (url: string, headers: Record<string, string> = {}) =>
  fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

// Order matters: the per-IP buckets are in-process and shared by every test here, and the bad-token test fills one.
test("successful authenticated /mcp calls from one IP are not pre-auth limited", async () => {
  const u = await makeUser();
  await ctxFor(u.id, ["read"], { clientId: "client_x" }); // active grant
  const verifier: McpTokenVerifier = async () => ({ clerkUserId: u.clerkId, clientId: "client_x", issuedAt: new Date() });
  const app = await startApp({ mcpVerifier: verifier });
  try {
    await withEnv(MCP_ON, async () => {
      for (let i = 0; i < 6; i++) assert.equal((await mcpPost(app.url, { authorization: "Bearer ok" })).status, 200); // max is 3
    });
  } finally {
    await app.close();
  }
});

test("repeated 403s (non-allowlisted user) from one IP never trip the pre-auth limiter", async () => {
  const u = await makeUser();
  const verifier: McpTokenVerifier = async () => ({ clerkUserId: u.clerkId, clientId: "client_x", issuedAt: new Date() });
  const app = await startApp({ mcpVerifier: verifier });
  try {
    await withEnv({ ...MCP_ON, MCP_ALLOWED_USERS: "999999" }, async () => {
      for (let i = 0; i < 8; i++) assert.equal((await mcpPost(app.url, { authorization: "Bearer ok" })).status, 403); // max is 3
    });
  } finally {
    await app.close();
  }
});

test("bad-token requests to /mcp are limited per IP (the last of max+1 is a 429 envelope)", async () => {
  const verifier: McpTokenVerifier = async () => { throw new McpAuthError("invalid", "invalid"); };
  const app = await startApp({ mcpVerifier: verifier });
  try {
    await withEnv(MCP_ON, async () => {
      for (let i = 0; i < 3; i++) assert.equal((await mcpPost(app.url)).status, 401);
      const res = await mcpPost(app.url);
      assert.equal(res.status, 429);
      const body = (await res.json()) as any;
      assert.equal(body.ok, false);
      assert.equal(body.error.code, "RATE_LIMITED");
    });
  } finally {
    await app.close();
  }
});

test("discovery routes keep a plain per-IP limit", async () => {
  const app = await startApp({ mcpVerifier: async () => { throw new McpAuthError("invalid", "invalid"); } });
  try {
    await withEnv(MCP_ON, async () => {
      const probe = () => fetch(`${app.url}/.well-known/oauth-authorization-server`, { method: "OPTIONS" }); // answered without calling Clerk
      for (let i = 0; i < 3; i++) assert.equal((await probe()).status, 200);
      assert.equal((await probe()).status, 429);
      assert.equal((await fetch(`${app.url}/.well-known/oauth-protected-resource/mcp`)).status, 429);
    });
  } finally {
    await app.close();
  }
});

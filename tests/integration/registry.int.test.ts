import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { db } from "../../db.js";
import { mcpAuditLog } from "../../drizzle/schema.js";
import { pruneAuditLog } from "../../src/mcp/audit.js";
import { __testTimeoutMs, __testTools, defineTool, findTool, ok, runTool } from "../../src/mcp/registry.js";
import { revokeGrant } from "../../src/mcp/grants.js";
import { McpAuthError, type McpTokenVerifier } from "../../src/mcp/types.js";
import { closeDb, ctxFor, makeUser, resetDb, startApp, withEnv } from "./helpers.js";

const CLIENT = "client_x";
const ON = { MCP_ENABLED: true, MCP_RESOURCE_URL: "https://api.example.test/mcp", MCP_ALLOWED_USERS: undefined };

// "Bearer good-<clerkId>" -> fresh token; "Bearer old-<clerkId>" -> token issued in 1970 (before any revoke).
const verifier: McpTokenVerifier = async (auth) => {
  const m = /^Bearer (good|old)-(.+)$/.exec(auth ?? "");
  if (!m) throw new McpAuthError("invalid", "invalid");
  return { clerkUserId: m[2], clientId: CLIENT, issuedAt: m[1] === "old" ? new Date(0) : new Date() };
};

let observed: unknown[] = [];
let BASE_TOOLS: Parameters<typeof __testTools>[0] = [];
const echo = defineTool({
  name: "test_echo",
  description: "Echoes n back.",
  input: z.object({ n: z.number().int() }),
  policy: { permissions: ["read"], destructive: false },
  run: async (_ctx, { n }) => ok({ n, targetIds: { cardId: n } }, `n is ${n}`),
});
const write = defineTool({
  name: "test_write",
  description: "Write tool that looks at its own audit row, then fails.",
  input: z.object({}),
  policy: { permissions: ["write"], destructive: false },
  run: async (ctx) => {
    observed = await db.select().from(mcpAuditLog)
      .where(and(eq(mcpAuditLog.requestId, ctx.requestId), eq(mcpAuditLog.outcome, "started")));
    throw new Error("secret internals");
  },
});
const both = defineTool({
  name: "test_link",
  description: "Needs write and lookups.",
  input: z.object({}),
  policy: { permissions: ["write", "lookups"], destructive: false },
  run: async () => ok({}, "linked"),
});
let aborted = false;
const slow = defineTool({
  name: "test_slow",
  description: "Waits until aborted.",
  input: z.object({}),
  policy: { permissions: ["write"], destructive: false },
  run: async (ctx) => {
    await sleep(2_000, undefined, { signal: ctx.signal }).catch(() => (aborted = ctx.signal.aborted));
    return ok({}, "done");
  },
});

let ran = false;
const badRefine = defineTool({
  name: "test_bad_refine",
  description: "Input check throws a plain Error (Zod's safeParse does not catch it).",
  input: z.object({}).refine(() => { throw new Error("secret refine"); }),
  policy: { permissions: ["write"], destructive: false },
  run: async () => { ran = true; return ok({}, "ran"); },
});
const plainWrite = defineTool({
  name: "test_plain_write",
  description: "Write tool that records that it ran.",
  input: z.object({}),
  policy: { permissions: ["write"], destructive: false },
  run: async () => { ran = true; return ok({}, "ran"); },
});
// Throws before runTool's try: only the server-level backstop can catch it. Registered only in its own test,
// because tools/list reads the policy too.
const brokenPolicy = {
  name: "test_broken",
  description: "Policy access throws.",
  input: z.object({}),
  get policy(): never { throw new Error("secret backstop"); },
  run: async () => ok({}, "unreachable"),
};

const auditRows = (requestId: string) => db.select().from(mcpAuditLog).where(eq(mcpAuditLog.requestId, requestId));
/** Standard-level and denied rows are written best effort (not awaited by runTool), so wait for them. */
async function auditRowsSoon(requestId: string) {
  for (let i = 0; i < 50; i++) {
    const rows = await auditRows(requestId);
    if (rows.length) return rows;
    await sleep(10);
  }
  return [];
}

before(async () => {
  await resetDb();
  __testTools(BASE_TOOLS);
});
BASE_TOOLS = [echo, write, both, slow, badRefine, plainWrite];
beforeEach(() => { observed = []; aborted = false; ran = false; });
after(async () => {
  __testTools([]);
  await resetDb();
  await closeDb();
});

test("read-only grant calling a write tool is denied and audited", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read"]);
  const r = await runTool(findTool("test_write"), ctx, {});
  assert.equal(r.isError, true);
  assert.equal(r.content[0].text, "Turn on 'Write' for this app in Cortinho → Settings → Connected apps.");
  assert.equal(observed.length, 0); // handler never ran
  const [row] = await auditRowsSoon(ctx.requestId);
  assert.equal(row.outcome, "denied");
  assert.equal(row.errorCode, "permission_denied");
  assert.deepEqual(row.permissionsRequired, ["write"]);
  assert.equal(row.grantId, ctx.grant.id);
  assert.equal(row.clientId, ctx.grant.clientId);
});

test("tool needing write+lookups with only write is denied", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  const r = await runTool(findTool("test_link"), ctx, {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /'Lookups'/);
  const [row] = await auditRowsSoon(ctx.requestId);
  assert.equal(row.outcome, "denied");
  assert.deepEqual(row.permissionsRequired, ["write", "lookups"]);
});

test("write tool leaves a started row before its handler runs", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  const r = await runTool(findTool("test_write"), ctx, {});
  // the handler saw its own committed `started` row
  assert.equal(observed.length, 1);
  // thrown errors are generic for the client: no internals
  assert.equal(r.isError, true);
  assert.equal(r.content[0].text, "Something went wrong.");
  assert.doesNotMatch(JSON.stringify(r), /secret internals/);
  const rows = await auditRows(ctx.requestId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "error");
  assert.equal(rows[0].errorCode, "internal");
  assert.equal(typeof rows[0].durationMs, "number");
});

test("invalid args are a tool error, not a crash", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read"]);
  const r = await runTool(findTool("test_echo"), ctx, { n: "two" });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /^Invalid arguments/);
  const [row] = await auditRowsSoon(ctx.requestId);
  assert.equal(row.outcome, "tool_error");
  assert.equal(row.errorCode, "invalid_args");
});

test("successful call strips targetIds into the audit row", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read"]);
  const r = await runTool(findTool("test_echo"), ctx, { n: 3 });
  assert.equal(r.isError, undefined);
  assert.deepEqual(r.structuredContent, { n: 3 });
  assert.deepEqual(r.content, [{ type: "text", text: "n is 3" }, { type: "text", text: '{"n":3}' }]);
  assert.doesNotMatch(JSON.stringify(r), /cardId/);
  const [row] = await auditRowsSoon(ctx.requestId);
  assert.equal(row.outcome, "ok");
  assert.deepEqual(row.targetIds, { cardId: 3 });
});

test("a throwing input check is a generic internal error and still finishes the write audit", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  const r = await runTool(findTool("test_bad_refine"), ctx, {});
  assert.equal(r.isError, true);
  assert.equal(r.content[0].text, "Something went wrong.");
  assert.doesNotMatch(JSON.stringify(r), /secret refine/);
  assert.equal(ran, false);
  const rows = await auditRows(ctx.requestId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, "error"); // finished, not left `started`
  assert.equal(rows[0].errorCode, "internal");
});

test("if auditStart fails the write handler does not run", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  await db.execute(sql`CREATE OR REPLACE FUNCTION test_fail_audit() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$ LANGUAGE plpgsql`);
  await db.execute(sql`CREATE TRIGGER test_fail_audit BEFORE INSERT ON mcp_audit_log FOR EACH ROW EXECUTE FUNCTION test_fail_audit()`);
  try {
    const r = await runTool(findTool("test_plain_write"), ctx, {});
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, "Something went wrong.");
    assert.equal((r.structuredContent as any).error.code, "internal");
    assert.equal(ran, false);
  } finally {
    await db.execute(sql`DROP TRIGGER test_fail_audit ON mcp_audit_log`);
    await db.execute(sql`DROP FUNCTION test_fail_audit()`);
  }
});

test("tool over 30s times out", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  __testTimeoutMs(50);
  try {
    const t0 = Date.now();
    const r = await runTool(findTool("test_slow"), ctx, {});
    assert.ok(Date.now() - t0 < 1_000);
    assert.equal(r.isError, true);
    assert.equal((r.structuredContent as any).error.code, "timeout");
    const [row] = await auditRows(ctx.requestId);
    assert.equal(row.outcome, "error");
    assert.equal(row.errorCode, "timeout");
    await sleep(20);
    assert.equal(aborted, true); // the handler's signal was aborted
  } finally {
    __testTimeoutMs(30_000);
  }
});

test("test hooks refuse outside NODE_ENV=test", async () => {
  await withEnv({ NODE_ENV: "production" }, () => {
    assert.throws(() => __testTools([]));
    assert.throws(() => __testTimeoutMs(1));
  });
});

test("end-to-end over HTTP", async () => {
  const u = await makeUser({ currency: "EUR" });
  await ctxFor(u.id, ["read"], { clientId: CLIENT }); // existing grant: no Clerk lookup for the client name
  const app = await startApp({ mcpVerifier: verifier });
  try {
    await withEnv(ON, async () => {
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer good-${u.clerkId}` } },
      }));
      const { tools } = await client.listTools();
      const t = tools.find((x) => x.name === "test_echo");
      assert.ok(t);
      assert.deepEqual(t.annotations, { readOnlyHint: true, destructiveHint: false });
      assert.equal(tools.find((x) => x.name === "test_write")?.annotations?.readOnlyHint, false);
      assert.equal((t.inputSchema.properties as any).n.type, "integer");

      const r = await client.callTool({ name: "test_echo", arguments: { n: 2 } });
      assert.deepEqual(r.structuredContent, { n: 2 });
      assert.deepEqual(r.content, [{ type: "text", text: "n is 2" }, { type: "text", text: '{"n":2}' }]);
      await client.close();

      // stateless: no standalone SSE stream
      const get = await fetch(`${app.url}/mcp`, {
        headers: { authorization: `Bearer good-${u.clerkId}`, accept: "text/event-stream" },
      });
      assert.equal(get.status, 405);
    });
  } finally {
    await app.close();
  }
});

test("server backstop hides errors thrown outside runTool's try; task calls are refused", async () => {
  const u = await makeUser();
  await ctxFor(u.id, ["read"], { clientId: CLIENT });
  __testTools([...BASE_TOOLS, brokenPolicy as any]);
  const app = await startApp({ mcpVerifier: verifier });
  try {
    await withEnv(ON, async () => {
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer good-${u.clerkId}` } },
      }));
      const r = await client.callTool({ name: "test_broken", arguments: {} });
      assert.equal(r.isError, true);
      assert.deepEqual((r.content as any)[0], { type: "text", text: "Something went wrong." });
      assert.doesNotMatch(JSON.stringify(r), /secret backstop/);

      await assert.rejects(
        client.request(
          { method: "tools/call", params: { name: "test_echo", arguments: { n: 1 }, task: { ttl: 1000 } } },
          CallToolResultSchema,
        ),
        /does not support task/, // refused by the SDK's Server (no tasks capability), before our handler
      );
      await client.close();
    });
  } finally {
    __testTools(BASE_TOOLS);
    await app.close();
  }
});

test("revoked grant gets the same 401 challenge as a bad token", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read"], { clientId: CLIENT });
  await revokeGrant(u.id, ctx.grant.id);
  const app = await startApp({ mcpVerifier: verifier });
  try {
    await withEnv(ON, async () => {
      const res = await fetch(`${app.url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer old-${u.clerkId}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(res.status, 401);
      assert.equal(
        res.headers.get("www-authenticate"),
        'Bearer resource_metadata="https://api.example.test/.well-known/oauth-protected-resource/mcp"',
      );
    });
  } finally {
    await app.close();
  }
});

test("pruneAuditLog deletes only rows older than 90 days, in batches", async () => {
  const u = await makeUser();
  await db.execute(sql`DELETE FROM mcp_audit_log`);
  const row = (age: string) => sql`(${u.id}, 'c', 't', '{read}', 'ok', 'r', now() - ${age}::interval)`;
  await db.execute(sql`INSERT INTO mcp_audit_log (user_id, client_id, tool, permissions_required, outcome, request_id, created_at)
    SELECT ${u.id}, 'c', 't', '{read}', 'ok', 'r', now() - interval '91 days' FROM generate_series(1, 12000)`);
  await db.execute(sql`INSERT INTO mcp_audit_log (user_id, client_id, tool, permissions_required, outcome, request_id, created_at)
    VALUES ${row("1 day")}, ${row("89 days")}, ${row("0 days")}`);
  assert.equal(await pruneAuditLog(), 12_000);
  const [{ n }] = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM mcp_audit_log`);
  assert.equal(n, 3);
});

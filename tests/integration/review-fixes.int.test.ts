import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { db } from "../../db.js";
import { priceHistory, sealedPriceHistory } from "../../drizzle/schema.js";
import { findTool, mcpActor, runTool, type McpContext } from "../../src/mcp/registry.js";
import { McpAuthError, type McpTokenVerifier } from "../../src/mcp/types.js";
import { closeDb, ctxFor, makeCard, makeSealed, makeUser, resetDb, startApp, testAuthStub, withEnv } from "./helpers.js";

const ON = { MCP_ENABLED: true, MCP_RESOURCE_URL: "https://api.example.test/mcp", MCP_ALLOWED_USERS: undefined };
const verifier: McpTokenVerifier = async (auth) => {
  const m = /^Bearer good-(.+)$/.exec(auth ?? "");
  if (!m) throw new McpAuthError("invalid", "invalid");
  return { clerkUserId: m[1], clientId: "client_x", issuedAt: new Date() };
};
const call = (ctx: McpContext, name: string, args: unknown = {}) => runTool(findTool(name), ctx, args);
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test("tools/list carries idempotent and open-world hints", async () => {
  const u = await makeUser();
  await ctxFor(u.id, ["read"], { clientId: "client_x" });
  const app = await startApp({ mcpVerifier: verifier });
  try {
    await withEnv(ON, async () => {
      const client = new Client({ name: "test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer good-${u.clerkId}` } },
      }));
      const { tools } = await client.listTools();
      const a = (n: string) => tools.find((t) => t.name === n)?.annotations;
      assert.deepEqual(a("get_card"), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      assert.deepEqual(a("update_card"), { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      assert.deepEqual(a("create_card"), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
      assert.deepEqual(a("add_card_log"), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
      assert.deepEqual(a("delete_card"), { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
      assert.deepEqual(a("lookup_market_price"), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
      assert.equal(a("link_card_to_justtcg")?.idempotentHint, true);
      await client.close();
    });
  } finally {
    await app.close();
  }
});

test("card actor names the verified domain before the self-reported name", () => {
  const grant = (clientName: string | null, clientVerifiedDomain: string | null) => ({ grant: { clientName, clientVerifiedDomain } }) as McpContext;
  assert.equal(mcpActor(grant("Totally Claude", "evil.example")).clientName, "evil.example");
  assert.equal(mcpActor(grant("Cursor", null)).clientName, "Cursor");
});

test("get_dashboard_stats no longer carries the timeline", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read"]);
  const d = data(await call(ctx, "get_dashboard_stats"));
  assert.equal(d.timeline, undefined);
  assert.ok(d.summary && d.recentCards);
});

test("log_card_price rounds to cents before comparing and storing, and refuses sub-cent values", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  const c = await makeCard(u.id);
  assert.equal(data(await call(ctx, "log_card_price", { cardId: c.id, value: 0.004 })).error.code, "invalid_args");
  const a = data(await call(ctx, "log_card_price", { cardId: c.id, value: 12.344 }));
  assert.equal(a.price.value, 12.34);
  assert.equal(data(await call(ctx, "log_card_price", { cardId: c.id, value: 12.34 })).duplicateOf, a.price.id);
  assert.equal((await db.select().from(priceHistory).where(eq(priceHistory.cardId, c.id))).length, 1);
});

test("log_sealed_price refuses values that round to zero", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  const s = await makeSealed(u.id);
  assert.equal(data(await call(ctx, "log_sealed_price", { sealedId: s.id, value: 0.004 })).error.code, "invalid_args");
  assert.equal((await db.select().from(sealedPriceHistory)).length, 0);
});

test("REST GET /cards?graded=true is accepted", async () => {
  const u = await makeUser();
  const app = await startApp({ restAuthStub: testAuthStub });
  try {
    for (const g of ["true", "false"]) {
      const res = await fetch(`${app.url}/api/v1/cards?graded=${g}`, { headers: { "x-test-user": String(u.id) } });
      assert.equal(res.status, 200, g);
    }
  } finally {
    await app.close();
  }
});

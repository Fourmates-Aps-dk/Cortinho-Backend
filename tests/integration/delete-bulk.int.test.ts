import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, cardEvents, mcpAuditLog, sealedProducts } from "../../drizzle/schema.js";
import { allTools, findTool, runTool, type McpContext } from "../../src/mcp/registry.js";
import { closeDb, ctxFor, makeCard, makeSealed, makeUser, resetDb, policyShape } from "./helpers.js";

const call = (ctx: McpContext, name: string, args: unknown = {}) => runTool(findTool(name), ctx, args);
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;
const errCode = (r: Awaited<ReturnType<typeof call>>) => data(r).error?.code;
const RW = ["read", "write"] as const;
const RWD = ["read", "write", "delete"] as const;
const deletedAt = async (id: number) => (await db.select().from(cards).where(eq(cards.id, id)))[0].deletedAt;

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test("tool policies", () => {
  for (const n of ["delete_card", "delete_sealed", "bulk_delete_cards"]) {
    assert.deepEqual(policyShape(allTools().find((t) => t.name === n)?.policy), { permissions: ["delete"], destructive: true }, n);
  }
  assert.deepEqual(policyShape(allTools().find((t) => t.name === "bulk_update_cards")?.policy), { permissions: ["write"], destructive: false });
});

test("grant without delete cannot delete", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...RW]);
  const c = await makeCard(u.id);
  const s = await makeSealed(u.id);
  for (const [name, args] of [["delete_card", { cardId: c.id }], ["bulk_delete_cards", { cardIds: [c.id] }], ["delete_sealed", { sealedId: s.id }]] as const) {
    assert.equal(errCode(await call(ctx, name, args)), "permission_denied", name);
  }
  assert.equal(await deletedAt(c.id), null);
  const [sp] = await db.select().from(sealedProducts).where(eq(sealedProducts.id, s.id));
  assert.equal(sp.deletedAt, null);
});

test("delete_card soft-deletes and get_card is then not_found", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...RWD]);
  const c = await makeCard(u.id);
  const r = await call(ctx, "delete_card", { cardId: c.id });
  assert.ok(!r.isError);
  assert.match(r.content[0].text, /bin/);
  assert.notEqual(await deletedAt(c.id), null);
  assert.equal(errCode(await call(ctx, "get_card", { cardId: c.id })), "not_found");
  assert.equal(errCode(await call(ctx, "delete_card", { cardId: c.id })), "not_found");
  const ev = await db.select().from(cardEvents).where(eq(cardEvents.cardId, c.id));
  assert.deepEqual(ev.map((e) => [e.type, e.source]), [["deleted", "mcp"]]);
  const [audit] = await db.select().from(mcpAuditLog).where(and(eq(mcpAuditLog.tool, "delete_card"), eq(mcpAuditLog.outcome, "ok")));
  assert.deepEqual(audit.targetIds, { cardId: c.id });
});

test("delete_card on a foreign card is not_found and leaves it intact", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const c = await makeCard(a.id);
  assert.equal(errCode(await call(await ctxFor(b.id, [...RWD]), "delete_card", { cardId: c.id })), "not_found");
  assert.equal(await deletedAt(c.id), null);
});

test("delete_sealed soft-deletes; foreign, missing and repeated are not_found", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const s = await makeSealed(a.id);
  const ctxA = await ctxFor(a.id, [...RWD]);
  assert.equal(errCode(await call(await ctxFor(b.id, [...RWD]), "delete_sealed", { sealedId: s.id })), "not_found");
  const r = await call(ctxA, "delete_sealed", { sealedId: s.id });
  assert.ok(!r.isError);
  assert.match(r.content[0].text, /bin/);
  assert.equal(errCode(await call(ctxA, "get_sealed", { sealedId: s.id })), "not_found");
  assert.equal(errCode(await call(ctxA, "delete_sealed", { sealedId: s.id })), "not_found");
  assert.equal(errCode(await call(ctxA, "delete_sealed", { sealedId: 999999 })), "not_found");
});

test("bulk_delete mixes own, foreign, missing and already-deleted ids", async () => {
  const u = await makeUser();
  const other = await makeUser();
  const ctx = await ctxFor(u.id, [...RWD]);
  const own = await makeCard(u.id);
  const own2 = await makeCard(u.id);
  const gone = await makeCard(u.id, {});
  await db.update(cards).set({ deletedAt: new Date() }).where(eq(cards.id, gone.id));
  const foreign = await makeCard(other.id);
  const r = await call(ctx, "bulk_delete_cards", { cardIds: [own.id, foreign.id, 999999, gone.id, own.id, own2.id] });
  assert.ok(!r.isError);
  const d = data(r);
  assert.equal(d.requested, 5);
  assert.equal(d.succeeded, 2);
  assert.deepEqual(d.results, [
    { id: own.id, ok: true },
    { id: foreign.id, ok: false, error: "not_found" },
    { id: 999999, ok: false, error: "not_found" },
    { id: gone.id, ok: false, error: "not_found" },
    { id: own2.id, ok: true },
  ]);
  assert.equal(await deletedAt(foreign.id), null);
  assert.notEqual(await deletedAt(own.id), null);
  const [audit] = await db.select().from(mcpAuditLog).where(and(eq(mcpAuditLog.tool, "bulk_delete_cards"), eq(mcpAuditLog.outcome, "ok")));
  assert.deepEqual(audit.targetIds, { cardIds: [own.id, own2.id] });
  assert.equal((await db.select().from(cardEvents)).filter((e) => e.type === "deleted").length, 2);
});

test("bulk over 50 ids, under 1 id or an empty patch is a validation tool_error", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...RWD]);
  const ids = Array.from({ length: 51 }, (_, i) => i + 1);
  assert.equal(errCode(await call(ctx, "bulk_delete_cards", { cardIds: ids })), "invalid_args");
  assert.equal(errCode(await call(ctx, "bulk_update_cards", { cardIds: ids, patch: { status: "sold" } })), "invalid_args");
  assert.equal(errCode(await call(ctx, "bulk_delete_cards", { cardIds: [] })), "invalid_args");
  assert.equal(errCode(await call(ctx, "bulk_update_cards", { cardIds: [1], patch: {} })), "invalid_args");
  assert.equal(errCode(await call(ctx, "bulk_update_cards", { cardIds: [1], patch: { status: "nope" } })), "invalid_args");
});

test("bulk_update writes one event per changed card", async () => {
  const u = await makeUser();
  const other = await makeUser();
  const ctx = await ctxFor(u.id, [...RW]);
  const a = await makeCard(u.id);
  const b = await makeCard(u.id, { status: "wishlist" });
  const same = await makeCard(u.id, { status: "for_sale" });
  const foreign = await makeCard(other.id);
  const r = await call(ctx, "bulk_update_cards", { cardIds: [a.id, b.id, same.id, foreign.id, 999999], patch: { status: "for_sale" } });
  assert.ok(!r.isError);
  const d = data(r);
  assert.equal(d.requested, 5);
  assert.equal(d.succeeded, 3);
  assert.deepEqual(d.results.map((x: any) => [x.id, x.ok]), [[a.id, true], [b.id, true], [same.id, true], [foreign.id, false], [999999, false]]);
  assert.equal(d.results[3].error, "not_found");
  const ev = await db.select().from(cardEvents);
  assert.deepEqual(ev.map((e) => [e.cardId, e.type, e.source]).sort(), [[a.id, "status_changed", "mcp"], [b.id, "status_changed", "mcp"]].sort());
  const [fc] = await db.select().from(cards).where(eq(cards.id, foreign.id));
  assert.notEqual(fc.status, "for_sale");
  const [audit] = await db.select().from(mcpAuditLog).where(and(eq(mcpAuditLog.tool, "bulk_update_cards"), eq(mcpAuditLog.outcome, "ok")));
  assert.deepEqual(audit.targetIds, { cardIds: [a.id, b.id, same.id] });
});

test("bulk_update isPublic works", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...RW]);
  const a = await makeCard(u.id);
  const r = await call(ctx, "bulk_update_cards", { cardIds: [a.id], patch: { isPublic: true } });
  assert.equal(data(r).succeeded, 1);
  const [c] = await db.select().from(cards).where(eq(cards.id, a.id));
  assert.equal(c.isPublic, true);
});

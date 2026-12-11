import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, cardEvents, gradingCompanies, mcpAuditLog, priceHistory } from "../../drizzle/schema.js";
import { allTools, findTool, runTool, type McpContext } from "../../src/mcp/registry.js";
import { MAX_KEY_WAITERS, withKeyLock } from "../../src/mcp/duplicates.js";
import { closeDb, ctxFor, makeCard, makeUser, resetDb, policyShape } from "./helpers.js";

const call = (ctx: McpContext, name: string, args: unknown = {}) => runTool(findTool(name), ctx, args);
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;
const errCode = (r: Awaited<ReturnType<typeof call>>) => data(r).error?.code;
const FULL = ["read", "write"] as const;

/** The lookup table survives resetDb but is empty in a fresh test DB. */
async function psa(): Promise<number> {
  await db.insert(gradingCompanies).values({ name: "PSA", abbr: "PSA" }).onConflictDoNothing();
  return (await db.select().from(gradingCompanies).where(eq(gradingCompanies.abbr, "PSA")))[0].id;
}

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test("tool policies", () => {
  for (const n of ["create_card", "update_card", "set_card_visibility", "set_target_price", "log_card_price", "add_card_log"]) {
    assert.deepEqual(policyShape(allTools().find((t) => t.name === n)?.policy), { permissions: ["write"], destructive: false }, n);
  }
  assert.deepEqual(policyShape(allTools().find((t) => t.name === "get_card_timeline")?.policy), { permissions: ["read"], destructive: false });
});

test("create_card then get_card_timeline shows created by the client", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL], { clientName: "Claude Desktop" });
  const created = await call(ctx, "create_card", { name: "Charizard", setName: "Base Set", currentValue: 100 });
  assert.ok(!created.isError);
  const id = data(created).card.id;
  assert.strictEqual(data(created).card.currentValue, 100);
  const tl = data(await call(ctx, "get_card_timeline", { cardId: id }));
  assert.equal(tl.items[0].type, "created");
  assert.equal(tl.items[0].source, "mcp");
  assert.equal(tl.items[0].clientName, "Claude Desktop");
});

test("update on a deleted card is not_found", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const c = await makeCard(u.id);
  await db.update(cards).set({ deletedAt: new Date() }).where(eq(cards.id, c.id));
  for (const [name, args] of [
    ["update_card", { cardId: c.id, name: "x" }], ["set_card_visibility", { cardId: c.id, isPublic: true }],
    ["set_target_price", { cardId: c.id, targetPrice: 5 }], ["log_card_price", { cardId: c.id, value: 5 }],
    ["add_card_log", { cardId: c.id, note: "hi" }], ["get_card_timeline", { cardId: c.id }],
  ] as const) {
    assert.equal(errCode(await call(ctx, name, args)), "not_found", name);
  }
});

test("update, visibility and target price are recorded on the timeline", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL], { clientName: "Claude" });
  const c = await makeCard(u.id);
  assert.ok(!(await call(ctx, "update_card", { cardId: c.id, name: "Renamed" })).isError);
  assert.equal(data(await call(ctx, "set_card_visibility", { cardId: c.id, isPublic: true })).card.isPublic, true);
  assert.equal(data(await call(ctx, "set_target_price", { cardId: c.id, targetPrice: 42 })).card.targetPrice, 42);
  assert.equal(data(await call(ctx, "set_target_price", { cardId: c.id, targetPrice: null })).card.targetPrice, null);
  const types = data(await call(ctx, "get_card_timeline", { cardId: c.id })).items.map((e: any) => e.type);
  assert.deepEqual(types, ["updated", "updated", "visibility_changed", "updated"]);
});

test("log_card_price logs a manual price and add_card_log adds a note", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL], { clientName: "Claude" });
  const c = await makeCard(u.id);
  const p = await call(ctx, "log_card_price", { cardId: c.id, value: 12.5, note: "checked" });
  assert.ok(!p.isError);
  assert.equal(data(p).price.value, 12.5);
  assert.equal(data(p).price.source, "manual");
  assert.equal(errCode(await call(ctx, "log_card_price", { cardId: c.id, value: 0 })), "invalid_args");
  const n = await call(ctx, "add_card_log", { cardId: c.id, note: "  graded soon " });
  assert.ok(!n.isError);
  const items = data(await call(ctx, "get_card_timeline", { cardId: c.id })).items;
  assert.deepEqual(items.map((e: any) => e.type).sort(), ["note", "price_logged"]);
  const logged = items.find((e: any) => e.type === "price_logged");
  assert.strictEqual(logged.changes.currentValue.to, 12.5);
  assert.strictEqual(logged.changes.currentValue.from, null);
  assert.deepEqual(data(await call(ctx, "get_card_timeline", { cardId: c.id })).currency, { stored: "USD", display: "USD" });
  const future = new Date(Date.now() + 3600_000).toISOString();
  assert.equal(errCode(await call(ctx, "add_card_log", { cardId: c.id, note: "x", occurredAt: future })), "invalid_args");
  assert.equal(errCode(await call(ctx, "add_card_log", { cardId: c.id, note: "x", occurredAt: "yesterday" })), "invalid_args");
});

test("same create_card twice returns duplicateOf", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const args = { name: "Charizard", setName: "Base Set", cardNumber: "4", gradeCompanyId: await psa(), gradeValue: 9 };
  const a = data(await call(ctx, "create_card", args));
  const b = await call(ctx, "create_card", args);
  assert.ok(!b.isError);
  assert.equal(data(b).duplicateOf, a.card.id);
  assert.equal(data(b).card.id, a.card.id);
  assert.match(b.content[0].text, /^Already created (just now|1 minute ago); returned the existing card\. Pass allowDuplicate to create another\.$/);
  assert.equal((await db.select().from(cards)).length, 1);
  // a different grade is not a duplicate
  assert.equal(data(await call(ctx, "create_card", { ...args, gradeValue: 10 })).duplicateOf, undefined);
});

test("a soft-deleted card is never a duplicate", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const a = data(await call(ctx, "create_card", { name: "Mew" }));
  await db.update(cards).set({ deletedAt: new Date() }).where(eq(cards.id, a.card.id));
  const b = data(await call(ctx, "create_card", { name: "Mew" }));
  assert.equal(b.duplicateOf, undefined);
  assert.notEqual(b.card.id, a.card.id);
});

test("allowDuplicate creates a second card", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  await call(ctx, "create_card", { name: "Mew" });
  const b = data(await call(ctx, "create_card", { name: "Mew", allowDuplicate: true }));
  assert.equal(b.duplicateOf, undefined);
  assert.equal((await db.select().from(cards)).length, 2);
});

test("parallel duplicate creates make one record", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const rs = await Promise.all([call(ctx, "create_card", { name: "Pikachu" }), call(ctx, "create_card", { name: "Pikachu" })]);
  assert.equal((await db.select().from(cards)).length, 1);
  assert.equal(rs.filter((r) => data(r).duplicateOf !== undefined).length, 1);
});

test("a flood of parallel create_card calls is capped: one card, the overflow is rate_limited, no errors", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const rs = await Promise.all(Array.from({ length: 8 }, () => call(ctx, "create_card", { name: "Eevee" })));
  assert.equal((await db.select().from(cards)).length, 1);
  const limited = rs.filter((r) => errCode(r) === "rate_limited");
  assert.equal(limited.length, 8 - MAX_KEY_WAITERS);
  assert.equal(rs.filter((r) => r.isError && errCode(r) !== "rate_limited").length, 0);
  assert.equal(rs.filter((r) => data(r).duplicateOf !== undefined).length, MAX_KEY_WAITERS - 1);
});

test("duplicates are per connection", async () => {
  const u = await makeUser();
  const a = await ctxFor(u.id, [...FULL], { clientId: "a" });
  const b = await ctxFor(u.id, [...FULL], { clientId: "b" });
  await call(a, "create_card", { name: "Mew" });
  assert.equal(data(await call(b, "create_card", { name: "Mew" })).duplicateOf, undefined);
  assert.equal((await db.select().from(cards)).length, 2);
});

test("log_card_price duplicate guard", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const c = await makeCard(u.id);
  const a = data(await call(ctx, "log_card_price", { cardId: c.id, value: 10 }));
  const b = await call(ctx, "log_card_price", { cardId: c.id, value: 10 });
  assert.equal(data(b).duplicateOf, a.price.id);
  assert.match(b.content[0].text, /^Already logged (just now|1 minute ago); returned the existing price\. Pass allowDuplicate to log another\.$/);
  assert.equal(data(await call(ctx, "log_card_price", { cardId: c.id, value: 11 })).duplicateOf, undefined);
  assert.equal(data(await call(ctx, "log_card_price", { cardId: c.id, value: 10, allowDuplicate: true })).duplicateOf, undefined);
  assert.equal((await db.select().from(priceHistory).where(eq(priceHistory.cardId, c.id))).length, 3);
});

test("the duplicate window is 2 minutes", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  await call(ctx, "create_card", { name: "Mew" });
  await db.update(mcpAuditLog).set({ createdAt: new Date(Date.now() - 3 * 60_000) });
  assert.equal(data(await call(ctx, "create_card", { name: "Mew" })).duplicateOf, undefined);
});

test("withKeyLock serialises per key and survives rejections", async () => {
  const order: string[] = [];
  const slow = (tag: string, ms: number, fail = false) => withKeyLock("k", async () => {
    order.push(`${tag}+`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`${tag}-`);
    if (fail) throw new Error(tag);
  });
  const rs = await Promise.allSettled([slow("a", 20, true), slow("b", 1), withKeyLock("other", async () => order.push("o"))]);
  assert.deepEqual(rs.map((r) => r.status), ["rejected", "fulfilled", "fulfilled"]);
  assert.deepEqual(order.filter((x) => x !== "o"), ["a+", "a-", "b+", "b-"]);
  assert.ok(order.indexOf("o") < order.indexOf("a-"));
});

test("write isolation: user B cannot touch user A's cards", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const card = await makeCard(a.id, { name: "Mine", isPublic: false });
  const ctxB = await ctxFor(b.id, [...FULL, "delete"]);
  for (const [name, args] of [
    ["update_card", { cardId: card.id, name: "Hacked" }], ["set_card_visibility", { cardId: card.id, isPublic: true }],
    ["set_target_price", { cardId: card.id, targetPrice: 1 }], ["log_card_price", { cardId: card.id, value: 1 }],
    ["add_card_log", { cardId: card.id, note: "x" }], ["get_card_timeline", { cardId: card.id }],
  ] as const) {
    assert.equal(errCode(await call(ctxB, name, args)), "not_found", name);
  }
  const [row] = await db.select().from(cards).where(eq(cards.id, card.id));
  assert.equal(row.name, "Mine");
  assert.equal(row.isPublic, false);
  assert.equal(row.targetPrice, null);
  assert.equal((await db.select().from(cardEvents).where(eq(cardEvents.cardId, card.id))).length, 0);
  assert.equal((await db.select().from(priceHistory).where(eq(priceHistory.cardId, card.id))).length, 0);
});

test("list_cards graded filter", async () => {
  const u = await makeUser();
  await makeCard(u.id, { name: "Slab", gradeCompanyId: await psa(), gradeValue: 9 } as any);
  await makeCard(u.id, { name: "Raw" });
  const ctx = await ctxFor(u.id, ["read"]);
  const names = async (args: object) => data(await call(ctx, "list_cards", args)).items.map((c: any) => c.name).sort();
  assert.deepEqual(await names({ graded: true }), ["Slab"]);
  assert.deepEqual(await names({ graded: false }), ["Raw"]);
  assert.deepEqual(await names({}), ["Raw", "Slab"]);
});

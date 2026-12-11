import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, cardEvents, notifications, sealedPriceHistory, sealedProducts, transactions, users } from "../../drizzle/schema.js";
import { allTools, findTool, runTool, type McpContext } from "../../src/mcp/registry.js";
import { closeDb, ctxFor, makeCard, makeSealed, makeUser, resetDb, policyShape } from "./helpers.js";

const call = (ctx: McpContext, name: string, args: unknown = {}) => runTool(findTool(name), ctx, args);
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;
const errCode = (r: Awaited<ReturnType<typeof call>>) => data(r).error?.code;
const FULL = ["read", "write"] as const;
const TX = { type: "buy", price: 12.5, transactionDate: "2026-01-02" } as const;

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test("tool policies", () => {
  for (const n of ["create_sealed", "update_sealed", "log_sealed_price", "create_transaction", "update_transaction", "update_profile", "mark_notifications_read"]) {
    assert.deepEqual(policyShape(allTools().find((t) => t.name === n)?.policy), { permissions: ["write"], destructive: false }, n);
  }
});

test("create_transaction with markCardSold marks the card sold and writes both events", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL], { clientName: "Claude" });
  const c = await makeCard(u.id);
  const r = await call(ctx, "create_transaction", { cardId: c.id, type: "sell", price: 99.5, transactionDate: "2026-02-03", markCardSold: true });
  assert.ok(!r.isError);
  assert.strictEqual(data(r).transaction.price, 99.5);
  assert.equal(data(r).cardStatus, "sold");
  assert.deepEqual(data(r).currency, { stored: "USD", display: "USD" });
  const [card] = await db.select().from(cards).where(eq(cards.id, c.id));
  assert.equal(card.status, "sold");
  const types = (await db.select().from(cardEvents).where(eq(cardEvents.cardId, c.id))).map((e) => e.type).sort();
  assert.deepEqual(types, ["status_changed", "transaction"]);
});

test("markCardSold with a non-sell type is invalid_args and writes nothing", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const c = await makeCard(u.id);
  assert.equal(errCode(await call(ctx, "create_transaction", { cardId: c.id, ...TX, markCardSold: true })), "invalid_args");
  assert.equal((await db.select().from(transactions)).length, 0);
});

test("create_transaction against another user's card is not_found and writes nothing", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const c = await makeCard(a.id);
  const ctxB = await ctxFor(b.id, [...FULL]);
  assert.equal(errCode(await call(ctxB, "create_transaction", { cardId: c.id, ...TX })), "not_found");
  await db.update(cards).set({ deletedAt: new Date() }).where(eq(cards.id, c.id));
  const ctxA = await ctxFor(a.id, [...FULL]);
  assert.equal(errCode(await call(ctxA, "create_transaction", { cardId: c.id, ...TX })), "not_found");
  assert.equal((await db.select().from(transactions)).length, 0);
});

test("same create_transaction twice returns duplicateOf", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const c = await makeCard(u.id);
  const args = { cardId: c.id, ...TX };
  const a = data(await call(ctx, "create_transaction", args));
  const b = await call(ctx, "create_transaction", args);
  assert.ok(!b.isError);
  assert.equal(data(b).duplicateOf, a.transaction.id);
  assert.match(b.content[0].text, /^Already created (just now|1 minute ago); returned the existing transaction\. Pass allowDuplicate to create another\.$/);
  assert.equal((await db.select().from(transactions)).length, 1);
  assert.equal(data(await call(ctx, "create_transaction", { ...args, price: 13 })).duplicateOf, undefined);
  assert.equal(data(await call(ctx, "create_transaction", { ...args, allowDuplicate: true })).duplicateOf, undefined);
  assert.equal((await db.select().from(transactions)).length, 3);
});

test("a transaction without a card works and duplicates compare null cardIds equal", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const a = data(await call(ctx, "create_transaction", TX));
  assert.equal(data(await call(ctx, "create_transaction", TX)).duplicateOf, a.transaction.id);
});

test("update_transaction patches fields and checks a new cardId", async () => {
  const u = await makeUser();
  const o = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const mine = await makeCard(u.id);
  const theirs = await makeCard(o.id);
  const t = data(await call(ctx, "create_transaction", { cardId: mine.id, ...TX })).transaction;
  const r = await call(ctx, "update_transaction", { transactionId: t.id, price: 20, note: "fixed" });
  assert.strictEqual(data(r).transaction.price, 20);
  assert.equal(data(r).transaction.note, "fixed");
  assert.equal(errCode(await call(ctx, "update_transaction", { transactionId: t.id, cardId: theirs.id })), "not_found");
  const [row] = await db.select().from(transactions).where(eq(transactions.id, t.id));
  assert.equal(row.cardId, mine.id);
});

test("create_sealed, duplicate guard, update_sealed and log_sealed_price", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const args = { name: "Booster Box", setName: "Base Set", productType: "box", purchasePrice: 100.5 };
  const a = data(await call(ctx, "create_sealed", args));
  assert.strictEqual(a.sealed.purchasePrice, 100.5);
  assert.deepEqual(a.currency, { stored: "USD", display: "USD" });
  const b = await call(ctx, "create_sealed", args);
  assert.equal(data(b).duplicateOf, a.sealed.id);
  assert.match(b.content[0].text, /^Already created (just now|1 minute ago); returned the existing sealed product\. Pass allowDuplicate to create another\.$/);
  assert.equal(data(await call(ctx, "create_sealed", { ...args, productType: "case" })).duplicateOf, undefined);
  assert.equal(data(await call(ctx, "create_sealed", { ...args, allowDuplicate: true })).duplicateOf, undefined);
  assert.equal((await db.select().from(sealedProducts)).length, 3);

  const up = data(await call(ctx, "update_sealed", { sealedId: a.sealed.id, quantity: 2, currentValue: 150 }));
  assert.equal(up.sealed.quantity, 2);
  assert.strictEqual(up.sealed.currentValue, 150);

  const p = data(await call(ctx, "log_sealed_price", { sealedId: a.sealed.id, value: 160.126, note: "ebay" }));
  assert.strictEqual(p.price.value, 160.13);
  const [row] = await db.select().from(sealedProducts).where(eq(sealedProducts.id, a.sealed.id));
  assert.equal(row.currentValue, "160.13");
  const again = data(await call(ctx, "log_sealed_price", { sealedId: a.sealed.id, value: 160.13 }));
  assert.equal(again.duplicateOf, p.price.id);
  assert.equal(data(await call(ctx, "log_sealed_price", { sealedId: a.sealed.id, value: 161 })).duplicateOf, undefined);
  assert.equal((await db.select().from(sealedPriceHistory).where(eq(sealedPriceHistory.sealedProductId, a.sealed.id))).length, 3);
});

test("a soft-deleted sealed product is never a duplicate", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, [...FULL]);
  const a = data(await call(ctx, "create_sealed", { name: "ETB" }));
  await db.update(sealedProducts).set({ deletedAt: new Date() }).where(eq(sealedProducts.id, a.sealed.id));
  assert.equal(data(await call(ctx, "create_sealed", { name: "ETB" })).duplicateOf, undefined);
});

test("update_profile updates and maps a username conflict to a tool error", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const ctxA = await ctxFor(a.id, [...FULL]);
  const ctxB = await ctxFor(b.id, [...FULL]);
  const r = await call(ctxA, "update_profile", { username: "Collector", bio: "hi", currency: "EUR" });
  assert.ok(!r.isError);
  assert.equal(data(r).profile.username, "collector");
  assert.equal(data(r).profile.currency, "EUR");
  assert.equal("clerkId" in data(r).profile, false);
  const dup = await call(ctxB, "update_profile", { username: "COLLECTOR" });
  assert.equal(dup.isError, true);
  assert.equal(errCode(dup), "conflict");
  assert.equal(dup.content[0].text, "That username is taken.");
  const [row] = await db.select().from(users).where(eq(users.id, b.id));
  assert.equal(row.username, null);
});

test("mark_notifications_read cannot touch another user's notifications", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const mk = async (userId: number) =>
    (await db.insert(notifications).values({ userId, type: "test", title: "t" }).returning())[0].id;
  const [a1, a2, b1] = [await mk(a.id), await mk(a.id), await mk(b.id)];
  const ctxA = await ctxFor(a.id, [...FULL]);
  await call(ctxA, "mark_notifications_read", { ids: [a1, b1] });
  const read = async (id: number) => (await db.select().from(notifications).where(eq(notifications.id, id)))[0].readAt != null;
  assert.deepEqual([await read(a1), await read(a2), await read(b1)], [true, false, false]);
  assert.ok(!(await call(ctxA, "mark_notifications_read", {})).isError);
  assert.deepEqual([await read(a2), await read(b1)], [true, false]);
  assert.equal(errCode(await call(ctxA, "mark_notifications_read", { ids: Array(201).fill(1) })), "invalid_args");
});

test("write isolation: user B cannot touch user A's sealed products or transactions", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const s = await makeSealed(a.id, { name: "Mine" });
  const c = await makeCard(a.id);
  const ctxA = await ctxFor(a.id, [...FULL]);
  const t = data(await call(ctxA, "create_transaction", { cardId: c.id, ...TX })).transaction;
  const ctxB = await ctxFor(b.id, [...FULL]);
  for (const [name, args] of [
    ["update_sealed", { sealedId: s.id, name: "Hacked" }], ["log_sealed_price", { sealedId: s.id, value: 1 }],
    ["update_transaction", { transactionId: t.id, price: 1 }],
  ] as const) {
    assert.equal(errCode(await call(ctxB, name, args)), "not_found", name);
  }
  assert.equal((await db.select().from(sealedProducts).where(eq(sealedProducts.id, s.id)))[0].name, "Mine");
  assert.equal((await db.select().from(sealedPriceHistory)).length, 0);
  assert.equal((await db.select().from(transactions).where(eq(transactions.id, t.id)))[0].price, "12.50");
});

test("mark_notifications_read with an empty ids list changes nothing", async () => {
  const a = await makeUser();
  await db.insert(notifications).values([{ userId: a.id, type: "test", title: "t" }, { userId: a.id, type: "test", title: "t2" }]);
  const ctx = await ctxFor(a.id, [...FULL]);
  assert.equal(errCode(await call(ctx, "mark_notifications_read", { ids: [] })), "invalid_args");
  const rows = await db.select().from(notifications).where(eq(notifications.userId, a.id));
  assert.ok(rows.every((n) => n.readAt == null));
});

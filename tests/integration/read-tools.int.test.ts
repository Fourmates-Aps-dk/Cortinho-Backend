import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, priceHistory, sealedPriceHistory, sealedProducts, transactions } from "../../drizzle/schema.js";
import { allTools, findTool, runTool, type McpContext } from "../../src/mcp/registry.js";
import { closeDb, ctxFor, makeCard, makeSealed, makeUser, resetDb, policyShape } from "./helpers.js";

const call = (ctx: McpContext, name: string, args: unknown = {}) => runTool(findTool(name), ctx, args);
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;
const errCode = (r: Awaited<ReturnType<typeof call>>) => data(r).error?.code;

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test("all read tools are registered, read-only and use the read permission", () => {
  const names = ["list_cards", "get_card", "get_card_price_history", "list_sealed", "get_sealed", "get_sealed_price_history",
    "list_transactions", "get_transaction", "get_transaction_summary", "get_dashboard_stats", "get_collection_summary",
    "get_portfolio_timeline", "get_profile", "list_notifications"];
  for (const n of names) {
    const t = allTools().find((x) => x.name === n);
    assert.ok(t, n);
    assert.deepEqual(policyShape(t.policy), { permissions: ["read"], destructive: false }, n);
  }
});

test("money fields are numbers", async () => {
  const u = await makeUser({ currency: "EUR" });
  const card = await makeCard(u.id, { currentValue: 12.5, purchasePrice: 5 } as any);
  const ctx = await ctxFor(u.id, ["read"]);
  const r = await call(ctx, "get_card", { cardId: card.id });
  assert.ok(!r.isError);
  assert.strictEqual(data(r).card.currentValue, 12.5);
  assert.strictEqual(data(r).card.purchasePrice, 5);
  assert.deepEqual(data(r).currency, { stored: "USD", display: "EUR" });
  assert.equal(data(r).card.userId, undefined);
});

test("money never leaks as numeric strings (lists, history, stats, transactions)", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id, { currentValue: 12.5, purchasePrice: 5, status: "collection" } as any);
  const s = await makeSealed(u.id, { currentValue: "30.00", purchasePrice: "20.00" });
  await db.insert(priceHistory).values({ cardId: card.id, value: "12.50" });
  await db.insert(sealedPriceHistory).values({ sealedProductId: s.id, value: "30.00" });
  await db.insert(transactions).values({ userId: u.id, cardId: card.id, type: "buy", price: "5.00", transactionDate: "2026-01-01" });
  await db.insert(transactions).values({ userId: u.id, type: "sell", price: "9.00", transactionDate: "2026-02-01" });
  const ctx = await ctxFor(u.id, ["read"]);

  const MONEY = new Set(["purchasePrice", "currentValue", "targetPrice", "marketPrice", "price", "value", "totalValue",
    "totalCost", "totalPl", "totalSpent", "totalEarned", "netPl"]);
  const bad: string[] = [];
  const walk = (v: unknown, path: string, key = ""): void => {
    if (typeof v === "string" && MONEY.has(key) && /^-?\d+(\.\d+)?$/.test(v)) bad.push(`${path}=${v}`);
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, key));
    else if (v && typeof v === "object" && !(v instanceof Date)) for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, k);
  };
  let moneySeen = 0;
  for (const [name, args] of [
    ["list_cards", {}], ["get_card_price_history", { cardId: card.id }], ["list_sealed", {}], ["get_sealed", { sealedId: s.id }],
    ["get_sealed_price_history", { sealedId: s.id }], ["list_transactions", {}], ["get_transaction_summary", {}],
    ["get_dashboard_stats", {}], ["get_collection_summary", {}], ["get_portfolio_timeline", {}],
  ] as const) {
    const r = await call(ctx, name, args);
    assert.ok(!r.isError, name);
    assert.deepEqual(data(r).currency, { stored: "USD", display: "USD" }, `${name} currency`);
    walk(data(r), name);
    moneySeen += JSON.stringify(data(r)).match(/"(currentValue|price|value|totalValue)":-?\d/g)?.length ?? 0;
  }
  assert.deepEqual(bad, []);
  assert.ok(moneySeen >= 8, `expected numeric money in results, saw ${moneySeen}`);
  assert.strictEqual(data(await call(ctx, "get_collection_summary")).totalValue, 12.5);
  assert.strictEqual(data(await call(ctx, "get_transaction_summary")).netPl, 4);
});

test("search is capped and literal", async () => {
  const u = await makeUser();
  await makeCard(u.id, { name: "100% Charizard" });
  await makeCard(u.id, { name: "Pikachu" });
  await makeCard(u.id, { name: "Mew_two" });
  await makeCard(u.id, { name: "MewXtwo" });
  const ctx = await ctxFor(u.id, ["read"]);

  const tooLong = await call(ctx, "list_cards", { search: "a".repeat(201) });
  assert.ok(tooLong.isError);
  assert.equal(errCode(tooLong), "invalid_args");
  assert.ok(!(await call(ctx, "list_cards", { search: "a".repeat(200) })).isError);

  const pct = data(await call(ctx, "list_cards", { search: "%" }));
  assert.deepEqual(pct.items.map((c: any) => c.name), ["100% Charizard"]);
  const us = data(await call(ctx, "list_cards", { search: "_" }));
  assert.deepEqual(us.items.map((c: any) => c.name), ["Mew_two"]);
  const bs = data(await call(ctx, "list_cards", { search: "\\" }));
  assert.equal(bs.total, 0);
});

test("list_cards paginates and caps pageSize at 100", async () => {
  const u = await makeUser();
  for (let i = 0; i < 25; i++) await makeCard(u.id, { name: `Card ${i}` });
  const ctx = await ctxFor(u.id, ["read"]);
  const r = data(await call(ctx, "list_cards", { page: 3, pageSize: 10 }));
  assert.equal(r.items.length, 5);
  assert.equal(r.total, 25);
  assert.equal(r.page, 3);
  assert.equal(r.pageSize, 10);
  for (const name of ["list_cards", "list_sealed", "list_transactions"]) {
    assert.equal(errCode(await call(ctx, name, { pageSize: 101 })), "invalid_args", name);
  }
});

test("soft-deleted cards and sealed products are not_found and absent from lists", async () => {
  const u = await makeUser();
  const gone = await makeCard(u.id, { name: "Gone" });
  const kept = await makeCard(u.id, { name: "Kept" });
  const goneS = await makeSealed(u.id, { name: "Gone box" });
  await db.update(cards).set({ deletedAt: new Date() }).where(eq(cards.id, gone.id));
  await db.update(sealedProducts).set({ deletedAt: new Date() }).where(eq(sealedProducts.id, goneS.id));
  const ctx = await ctxFor(u.id, ["read"]);

  const g = await call(ctx, "get_card", { cardId: gone.id });
  assert.equal(errCode(g), "not_found");
  assert.equal(data(g).error.message, `Card ${gone.id} not found.`);
  assert.equal(errCode(await call(ctx, "get_card_price_history", { cardId: gone.id })), "not_found");
  assert.equal(errCode(await call(ctx, "get_sealed", { sealedId: goneS.id })), "not_found");
  assert.equal(errCode(await call(ctx, "get_sealed_price_history", { sealedId: goneS.id })), "not_found");
  assert.deepEqual(data(await call(ctx, "list_cards")).items.map((c: any) => c.id), [kept.id]);
  assert.equal(data(await call(ctx, "list_sealed")).total, 0);
});

test("read isolation: user B cannot see user A's records", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const card = await makeCard(a.id, { name: "A card" });
  const sealed = await makeSealed(a.id);
  await db.insert(priceHistory).values({ cardId: card.id, value: "1.00" });
  await db.insert(sealedPriceHistory).values({ sealedProductId: sealed.id, value: "1.00" });
  const [tx] = await db.insert(transactions)
    .values({ userId: a.id, cardId: card.id, type: "buy", price: "1.00", transactionDate: "2026-01-01" })
    .returning({ id: transactions.id });
  await makeCard(b.id, { name: "B card" });
  const ctxB = await ctxFor(b.id, ["read", "write", "delete", "lookups"]);

  const cases: [string, unknown, string][] = [
    ["get_card", { cardId: card.id }, `Card ${card.id} not found.`],
    ["get_card_price_history", { cardId: card.id }, `Card ${card.id} not found.`],
    ["get_sealed", { sealedId: sealed.id }, `Sealed product ${sealed.id} not found.`],
    ["get_sealed_price_history", { sealedId: sealed.id }, `Sealed product ${sealed.id} not found.`],
    ["get_transaction", { transactionId: tx.id }, `Transaction ${tx.id} not found.`],
  ];
  for (const [name, args, msg] of cases) {
    const r = await call(ctxB, name, args);
    assert.ok(r.isError, name);
    assert.equal(errCode(r), "not_found", name);
    assert.equal(data(r).error.message, msg, name);
  }

  assert.equal(data(await call(ctxB, "list_cards")).items.some((c: any) => c.id === card.id), false);
  assert.equal(data(await call(ctxB, "list_cards")).total, 1);
  assert.equal(data(await call(ctxB, "list_sealed")).total, 0);
  assert.equal(data(await call(ctxB, "list_transactions")).total, 0);
  assert.equal(data(await call(ctxB, "list_transactions", { cardId: card.id })).total, 0);
  assert.equal(data(await call(ctxB, "get_transaction_summary")).total, 0);
  assert.equal(data(await call(ctxB, "get_collection_summary")).totalCards, 1);
});

test("get_profile, list_notifications and get_portfolio_timeline bounds", async () => {
  const u = await makeUser({ currency: "GBP" });
  const ctx = await ctxFor(u.id, ["read"]);
  const p = data(await call(ctx, "get_profile")).profile;
  assert.equal(p.currency, "GBP");
  assert.equal(p.clerkId, undefined);
  const n = data(await call(ctx, "list_notifications"));
  assert.deepEqual(n, { items: [], unread: 0 });
  assert.equal(errCode(await call(ctx, "list_notifications", { limit: 51 })), "invalid_args");
  assert.equal(errCode(await call(ctx, "get_portfolio_timeline", { days: 6 })), "invalid_args");
  assert.equal(errCode(await call(ctx, "get_portfolio_timeline", { days: 366 })), "invalid_args");
  assert.equal(data(await call(ctx, "get_portfolio_timeline")).days, 90);
});

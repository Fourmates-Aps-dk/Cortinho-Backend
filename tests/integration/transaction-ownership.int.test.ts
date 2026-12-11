import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, cardEvents, transactions } from "../../drizzle/schema.js";
import { findTool, runTool, type McpContext } from "../../src/mcp/registry.js";
import { forceCardEventFailure } from "../../src/services/cardEventService.js";
import { closeDb, ctxFor, makeCard, makeUser, resetDb, startApp, testAuthStub } from "./helpers.js";

const call = (ctx: McpContext, name: string, args: unknown = {}) => runTool(findTool(name), ctx, args);
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;
const BODY = { type: "sell", price: 10, transactionDate: "2026-03-01" } as const;

let app: Awaited<ReturnType<typeof startApp>>;
before(async () => { await resetDb(); app = await startApp({ restAuthStub: testAuthStub }); });
beforeEach(resetDb);
afterEach(() => forceCardEventFailure(false));
after(async () => { await app.close(); await resetDb(); await closeDb(); });

const rest = (userId: number, path: string, method: string, body?: unknown) =>
  fetch(`${app.url}/api/v1${path}`, {
    method,
    headers: { "x-test-user": String(userId), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

test("REST: creating a transaction on someone else's card is 404 and writes nothing", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const c = await makeCard(a.id, { name: "Secret Card" });
  const res = await rest(b.id, "/transactions", "POST", { ...BODY, cardId: c.id });
  assert.equal(res.status, 404);
  assert.equal((await db.select().from(transactions)).length, 0);
  assert.equal((await db.select().from(cardEvents).where(eq(cardEvents.cardId, c.id))).length, 0);
});

test("REST: moving a transaction onto someone else's card is 404 and leaves the row unchanged", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const mine = await makeCard(b.id);
  const theirs = await makeCard(a.id);
  const created = await (await rest(b.id, "/transactions", "POST", { ...BODY, cardId: mine.id })).json() as any;
  const res = await rest(b.id, `/transactions/${created.data.id}`, "PATCH", { cardId: theirs.id, price: 99 });
  assert.equal(res.status, 404);
  const [row] = await db.select().from(transactions).where(eq(transactions.id, created.data.id));
  assert.equal(row.cardId, mine.id);
  assert.equal(row.price, "10.00");
});

test("reads only embed a card the transaction's owner owns (rows already mis-linked in the DB)", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const theirs = await makeCard(a.id, { name: "Secret Card" });
  const mine = await makeCard(b.id, { name: "My Card" });
  const [bad] = await db.insert(transactions).values({ userId: b.id, cardId: theirs.id, type: "sell", price: "5", transactionDate: "2026-03-01" }).returning();
  const [good] = await db.insert(transactions).values({ userId: b.id, cardId: mine.id, type: "sell", price: "5", transactionDate: "2026-03-02" }).returning();

  const one = (await (await rest(b.id, `/transactions/${bad.id}`, "GET")).json() as any).data;
  assert.equal(one.card, null);
  const list = (await (await rest(b.id, "/transactions", "GET")).json() as any).data.items;
  assert.equal(list.find((t: any) => t.id === bad.id).card, null);
  assert.equal(list.find((t: any) => t.id === good.id).card.name, "My Card");
  const csv = await (await rest(b.id, "/transactions/export?year=2026", "GET")).text();
  assert.ok(!csv.includes("Secret Card"));

  const ctx = await ctxFor(b.id, ["read"]);
  assert.equal(data(await call(ctx, "get_transaction", { transactionId: bad.id })).transaction.card, null);
});

test("markCardSold is all or nothing: a failure after the card update leaves no sale", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  const c = await makeCard(u.id);
  forceCardEventFailure(true);
  const r = await call(ctx, "create_transaction", { cardId: c.id, ...BODY, markCardSold: true });
  assert.equal(data(r).error.code, "internal");
  forceCardEventFailure(false);
  assert.equal((await db.select().from(transactions)).length, 0);
  assert.equal((await db.select().from(cards).where(eq(cards.id, c.id)))[0].status, "collection");
});

test("duplicate + markCardSold says the card was NOT marked sold when it still isn't", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  const c = await makeCard(u.id);
  const args = { cardId: c.id, ...BODY };
  await call(ctx, "create_transaction", args); // first call without markCardSold
  const r = await call(ctx, "create_transaction", { ...args, markCardSold: true });
  assert.ok(data(r).duplicateOf);
  assert.match(r.content[0].text, /card was NOT marked sold.*update_card/);
  assert.equal(data(r).cardStatus, "collection");
  assert.equal((await db.select().from(cards).where(eq(cards.id, c.id)))[0].status, "collection");
});

test("create_transaction stores the cent-rounded price it compared", async () => {
  const u = await makeUser();
  const ctx = await ctxFor(u.id, ["read", "write"]);
  const a = data(await call(ctx, "create_transaction", { ...BODY, price: 10.004 }));
  assert.equal(a.transaction.price, 10);
  assert.equal(data(await call(ctx, "create_transaction", { ...BODY, price: 10.004 })).duplicateOf, a.transaction.id);
});

import { test, before, beforeEach, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { and, asc, eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cardEvents, cards, priceHistory, transactions } from "../../drizzle/schema.js";
import {
  bulkCreateCards, bulkSoftDeleteCards, bulkUpdateCards, createCard, logPrice, softDeleteCard, updateCard,
  type CreateCardInput,
} from "../../src/services/cardService.js";
import { importCards } from "../../src/services/importService.js";
import { tidyCards } from "../../src/services/tidyService.js";
import { createTransaction } from "../../src/services/transactionService.js";
import { forceCardEventFailure } from "../../src/services/cardEventService.js";
import { closeDb, makeCard, makeUser, resetDb } from "./helpers.js";

before(resetDb);
beforeEach(resetDb);
afterEach(() => forceCardEventFailure(false));
after(closeDb);

const FORCED = /forced card event failure/;
const events = (cardId?: number) =>
  db.select().from(cardEvents)
    .where(cardId === undefined ? undefined : eq(cardEvents.cardId, cardId))
    .orderBy(asc(cardEvents.id));
const newCard = (o: Partial<CreateCardInput> = {}) => ({ name: "Luka", category: "other", isRookie: false, isAutographed: false, isPatch: false, isGraded: false, isPublic: false, status: "collection", ...o }) as CreateCardInput;

test("createCard writes created/web", async () => {
  const u = await makeUser();
  const card = await createCard(u.id, newCard({ currentValue: 10 }));
  const ev = await events();
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].cardId, ev[0].userId, ev[0].type, ev[0].source], [card.id, u.id, "created", "web"]);
  assert.equal((await db.select().from(priceHistory)).length, 1);
});

test("bulkCreateCards (CSV route passes the import actor) writes one created event per inserted card", async () => {
  const u = await makeUser();
  const r = await bulkCreateCards(u.id, [{ name: "A", currentValue: 5 }, { name: "B" }, { name: "" }], { source: "import" });
  assert.equal(r.imported, 2);
  const ev = await events();
  assert.deepEqual(ev.map((e) => [e.type, e.source]), [["created", "import"], ["created", "import"]]);
  assert.equal(new Set(ev.map((e) => e.cardId)).size, 2);
});

test("updateCard writes only changed tracked fields", async () => {
  const u = await makeUser();
  const c = await makeCard(u.id, { name: "Old", notes: "x" });
  const out = await updateCard(u.id, c.id, { name: "New", notes: "x" });
  assert.equal(out?.name, "New");
  const ev = await events(c.id);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].type, "updated");
  assert.deepEqual(ev[0].changes, { name: { from: "Old", to: "New" } });
});

test("updateCard with no tracked change writes nothing", async () => {
  const u = await makeUser();
  const c = await makeCard(u.id, { name: "Same" });
  assert.ok(await updateCard(u.id, c.id, { name: "Same" }));
  assert.equal((await events(c.id)).length, 0);
});

test("updateCard on a missing, other user's or deleted card is null and writes nothing", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const c = await makeCard(a.id);
  assert.equal(await updateCard(b.id, c.id, { name: "x" }), null);
  await db.update(cards).set({ deletedAt: new Date() }).where(eq(cards.id, c.id));
  assert.equal(await updateCard(a.id, c.id, { name: "x" }), null);
  assert.equal((await events()).length, 0);
});

test("updateCard value change still auto-logs price history and records the event", async () => {
  const u = await makeUser();
  const c = await makeCard(u.id, { currentValue: 1 } as any);
  await updateCard(u.id, c.id, { currentValue: 7 });
  assert.equal((await db.select().from(priceHistory).where(eq(priceHistory.cardId, c.id))).length, 1);
  assert.deepEqual(Object.keys((await events(c.id))[0].changes!), ["currentValue"]);
});

test("bulkUpdateCards writes one event per updated card", async () => {
  const u = await makeUser();
  const other = await makeUser();
  const a = await makeCard(u.id);
  const b = await makeCard(u.id, { status: "wishlist" });
  const same = await makeCard(u.id, { status: "for_sale" });
  const foreign = await makeCard(other.id);
  const n = await bulkUpdateCards(u.id, [a.id, b.id, same.id, foreign.id], { status: "for_sale" });
  assert.deepEqual(n, [a.id, b.id, same.id]);
  const ev = await events();
  assert.deepEqual(ev.map((e) => [e.cardId, e.type, e.source]), [[a.id, "status_changed", "web"], [b.id, "status_changed", "web"]]);
});

test("softDeleteCard writes deleted", async () => {
  const u = await makeUser();
  const c = await makeCard(u.id);
  assert.equal(await softDeleteCard(u.id, c.id), true);
  assert.deepEqual((await events(c.id)).map((e) => [e.type, e.source]), [["deleted", "web"]]);
  assert.equal(await softDeleteCard(u.id, c.id), false);
  assert.equal((await events(c.id)).length, 1);
});

test("bulkSoftDeleteCards writes one per card", async () => {
  const u = await makeUser();
  const other = await makeUser();
  const a = await makeCard(u.id);
  const b = await makeCard(u.id);
  const foreign = await makeCard(other.id);
  assert.deepEqual(await bulkSoftDeleteCards(u.id, [a.id, b.id, foreign.id]), [a.id, b.id]);
  assert.deepEqual((await events()).map((e) => [e.cardId, e.type]), [[a.id, "deleted"], [b.id, "deleted"]]);
  assert.deepEqual(await bulkSoftDeleteCards(u.id, [a.id, b.id]), []);
  assert.equal((await events()).length, 2);
});

test("logPrice writes price_logged", async () => {
  const u = await makeUser();
  const c = await makeCard(u.id, { currentValue: 10 } as any);
  const entry = await logPrice(u.id, c.id, 12.5, "manual", "checked");
  assert.ok(entry);
  const ev = await events(c.id);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].type, "price_logged");
  assert.equal(ev[0].note, "checked");
  assert.deepEqual(ev[0].changes, { currentValue: { from: "10.00", to: "12.50" } });
  assert.equal(await logPrice(u.id, c.id + 999, 1), null);
  assert.equal((await events()).length, 1);
});

test("importCards writes created/import per row", async () => {
  const u = await makeUser();
  const r = await importCards(u.id, [{ name: "A", currentValue: "3" }, { name: "B" }]);
  assert.equal(r.imported, 2);
  assert.deepEqual((await events()).map((e) => [e.type, e.source]), [["created", "import"], ["created", "import"]]);
});

test("tidy apply writes updated", async () => {
  const u = await makeUser();
  const c = await makeCard(u.id, { name: "2023 Panini Prizm Luka Doncic #5 PSA 10 RC 🔥" });
  const changes = await tidyCards({ userId: u.id, apply: true, actor: { source: "system" } });
  assert.equal(changes.length, 1);
  const ev = await events(c.id);
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].type, ev[0].source], ["updated", "system"]);
  const [row] = await db.select().from(cards).where(eq(cards.id, c.id));
  for (const [k, v] of Object.entries(changes[0].patch)) assert.equal((row as any)[k], v);
});

test("createTransaction with cardId writes transaction", async () => {
  const u = await makeUser();
  const other = await makeUser();
  const c = await makeCard(u.id);
  const foreign = await makeCard(other.id);
  const base = { price: 12.5, transactionDate: "2026-01-01" };
  await createTransaction(u.id, { ...base, type: "buy", cardId: c.id });
  await createTransaction(u.id, { ...base, type: "sell", price: 40, cardId: c.id });
  await createTransaction(u.id, { ...base, type: "buy" });
  assert.equal(await createTransaction(u.id, { ...base, type: "buy", cardId: foreign.id }), null); // not theirs: refused
  const ev = await events();
  assert.deepEqual(ev.map((e) => [e.cardId, e.type, e.source, e.note]), [
    [c.id, "transaction", "web", "buy 12.5 USD"],
    [c.id, "transaction", "web", "sell 40 USD"],
  ]);
  assert.equal((await db.select().from(transactions)).length, 3);
});

test("event and change roll back together", async () => {
  const u = await makeUser();
  const c = await makeCard(u.id, { name: "Keep", currentValue: 10 } as any);
  forceCardEventFailure(true);
  await assert.rejects(updateCard(u.id, c.id, { name: "Changed", currentValue: 99 }), FORCED);
  await assert.rejects(softDeleteCard(u.id, c.id), FORCED);
  await assert.rejects(logPrice(u.id, c.id, 5), FORCED);
  await assert.rejects(createCard(u.id, newCard({ name: "Nope", currentValue: 3 })), FORCED);
  await assert.rejects(bulkUpdateCards(u.id, [c.id], { status: "sold" }), FORCED);
  await assert.rejects(bulkSoftDeleteCards(u.id, [c.id]), FORCED);
  await assert.rejects(createTransaction(u.id, { type: "buy", price: 1, transactionDate: "2026-01-01", cardId: c.id }), FORCED);
  await assert.rejects(importCards(u.id, [{ name: "Imp" }]), FORCED);
  await assert.rejects(bulkCreateCards(u.id, [{ name: "Bulk" }]), FORCED);
  forceCardEventFailure(false);
  const rows = await db.select().from(cards).where(eq(cards.userId, u.id));
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].name, rows[0].currentValue, rows[0].status, rows[0].deletedAt], ["Keep", "10.00", "collection", null]);
  assert.equal((await db.select().from(priceHistory)).length, 0);
  assert.equal((await db.select().from(transactions)).length, 0);
  assert.equal((await events()).length, 0);
});

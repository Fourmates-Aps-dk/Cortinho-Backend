import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db.js";
import { cardEvents, cards } from "../../drizzle/schema.js";
import { ValidationError } from "../../src/middleware/errorHandler.js";
import { TRACKED_FIELDS, WEB, addCardNote, listCardEvents, recordCardEvent } from "../../src/services/cardEventService.js";
import { closeDb, makeCard, makeUser, resetDb } from "./helpers.js";

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test("listCardEvents is null for another user's card", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const card = await makeCard(a.id);
  assert.equal(await listCardEvents(b.id, card.id, { page: 1, pageSize: 20 }), null);
  assert.equal(await addCardNote(b.id, card.id, { note: "hi" }, WEB), null);
  assert.deepEqual(await listCardEvents(a.id, card.id, { page: 1, pageSize: 20 }), { items: [], total: 0 });
});

test("soft-deleted cards have no timeline", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  await db.update(cards).set({ deletedAt: new Date() }).where(eq(cards.id, card.id));
  assert.equal(await listCardEvents(u.id, card.id, { page: 1, pageSize: 20 }), null);
  assert.equal(await addCardNote(u.id, card.id, { note: "hi" }, WEB), null);
});

test("addCardNote rejects a future date", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  await assert.rejects(addCardNote(u.id, card.id, { note: "hi", occurredAt: new Date(Date.now() + 86_400_000) }, WEB), ValidationError);
  await assert.rejects(addCardNote(u.id, card.id, { note: "hi", occurredAt: new Date("1900-01-01") }, WEB), ValidationError);
  await assert.rejects(addCardNote(u.id, card.id, { note: "hi", occurredAt: new Date("nope") }, WEB), ValidationError);
});

test("addCardNote rejects 2001 chars and empty notes, accepts 2000", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  await assert.rejects(addCardNote(u.id, card.id, { note: "x".repeat(2001) }, WEB), ValidationError);
  await assert.rejects(addCardNote(u.id, card.id, { note: "  " }, WEB), ValidationError);
  const ok = await addCardNote(u.id, card.id, { note: "x".repeat(2000) }, WEB);
  assert.equal(ok?.note?.length, 2000);
});

test("addCardNote stamps the actor, cleans clientName, and lists newest first", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  const older = await addCardNote(u.id, card.id, { note: "old", occurredAt: new Date(Date.now() - 86_400_000) }, WEB);
  const note = await addCardNote(u.id, card.id, { note: "new" }, { source: "mcp", clientName: "  Claude‮​  " });
  assert.equal(note?.type, "note");
  assert.equal(note?.source, "mcp");
  assert.equal(note?.clientName, "Claude");
  const list = await listCardEvents(u.id, card.id, { page: 1, pageSize: 20 });
  assert.deepEqual(list?.items.map((e) => e.id), [note!.id, older!.id]);
  assert.equal(list?.total, 2);
});

test("listCardEvents paginates and caps pageSize at 100", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  const at = new Date();
  await db.insert(cardEvents).values(
    Array.from({ length: 105 }, () => ({ cardId: card.id, userId: u.id, type: "updated", source: "web", occurredAt: at })),
  );
  const p1 = await listCardEvents(u.id, card.id, { page: 1, pageSize: 5000 });
  assert.equal(p1?.items.length, 100);
  assert.equal(p1?.total, 105);
  const p2 = await listCardEvents(u.id, card.id, { page: 2, pageSize: 100 });
  assert.equal(p2?.items.length, 5);
  assert.ok(p1!.items[0].id > p1!.items[1].id, "same occurredAt: id desc");
});

test("changes over 8kB are truncated, not rejected", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  await recordCardEvent(db, {
    cardId: card.id, userId: u.id, type: "updated", actor: WEB,
    changes: { notes: { from: "a".repeat(20_000), to: "b".repeat(20_000) } },
  });
  const [{ n }] = (await db.execute(sql`select octet_length(changes::text) as n from card_events`)) as unknown as { n: number }[];
  assert.ok(n <= 8192, `${n}`);
});

test("worst case: every tracked field with 20 kB strings fits the DB check", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  const big = "é\u0001😀".repeat(5000);
  const changes = Object.fromEntries(TRACKED_FIELDS.map((f) => [f, { from: big, to: big + "x" }]));
  await recordCardEvent(db, { cardId: card.id, userId: u.id, type: "updated", actor: WEB, changes });
  const [{ n }] = (await db.execute(sql`select octet_length(changes::text) as n from card_events`)) as unknown as { n: number }[];
  assert.ok(n <= 8192, `${n}`);
});

test("recordCardEvent works inside a transaction", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  await db.transaction((tx) => recordCardEvent(tx, { cardId: card.id, userId: u.id, type: "created", actor: { source: "import" } }));
  const list = await listCardEvents(u.id, card.id, { page: 1, pageSize: 20 });
  assert.equal(list?.items[0].source, "import");
});

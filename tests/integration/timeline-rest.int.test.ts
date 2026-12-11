import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cardEvents } from "../../drizzle/schema.js";
import { createApp } from "../../src/app.js";
import { WEB, addCardNote } from "../../src/services/cardEventService.js";
import { ValidationError } from "../../src/middleware/errorHandler.js";
import { closeDb, makeCard, makeUser, resetDb, startApp, testAuthStub, withEnv } from "./helpers.js";

let app: Awaited<ReturnType<typeof startApp>>;
before(async () => {
  await resetDb();
  app = await startApp({ restAuthStub: testAuthStub });
});
after(async () => {
  await app.close();
  await resetDb();
  await closeDb();
});

const call = (userId: number, path: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${app.url}/api/v1${path}`, {
    method: init.method ?? "GET",
    headers: { "x-test-user": String(userId), "content-type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

test("restAuthStub is refused outside NODE_ENV=test", async () => {
  await withEnv({ NODE_ENV: "production" }, () => {
    assert.throws(() => createApp({ restAuthStub: testAuthStub }), /test/);
  });
});

test("GET events of own card", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  await addCardNote(u.id, card.id, { note: "first" }, WEB);
  const res = await call(u.id, `/cards/${card.id}/events`);
  assert.equal(res.status, 200);
  const { data } = (await res.json()) as any;
  assert.equal(data.total, 1);
  assert.deepEqual(Object.keys(data.items[0]).sort(),
    ["changes", "clientName", "createdAt", "id", "note", "occurredAt", "source", "type"]);
  assert.equal(data.items[0].note, "first");
  assert.equal(data.items[0].source, "web");
});

test("GET events of another user's card is 404", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const card = await makeCard(a.id);
  const res = await call(b.id, `/cards/${card.id}/events`);
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as any).error.code, "NOT_FOUND");
  assert.equal((await call(b.id, `/cards/${card.id}/events`, { method: "POST", body: { note: "x" } })).status, 404);
});

test("POST note returns 201 and appears in GET", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  const res = await call(u.id, `/cards/${card.id}/events`, { method: "POST", body: { note: "  hello  " } });
  assert.equal(res.status, 201);
  const { data } = (await res.json()) as any;
  assert.equal(data.type, "note");
  assert.equal(data.note, "hello");
  assert.equal(data.source, "web");
  assert.equal("userId" in data || "cardId" in data, false);
  const list = (await (await call(u.id, `/cards/${card.id}/events`)).json()) as any;
  assert.deepEqual(list.data.items.map((e: any) => e.id), [data.id]);
});

test("validation: bad id, paging, note and date are 400", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  const base = `/cards/${card.id}/events`;
  assert.equal((await call(u.id, "/cards/abc/events")).status, 400);
  assert.equal((await call(u.id, `${base}?page=0`)).status, 400);
  assert.equal((await call(u.id, `${base}?pageSize=101`)).status, 400);
  assert.equal((await call(u.id, base, { method: "POST", body: { note: "   " } })).status, 400);
  assert.equal((await call(u.id, base, { method: "POST", body: { note: "x".repeat(2001) } })).status, 400);
  assert.equal((await call(u.id, base, { method: "POST", body: { note: "x", occurredAt: "yesterday" } })).status, 400);
  assert.equal((await call(u.id, base, { method: "POST", body: { note: "x", occurredAt: new Date(Date.now() + 300_000).toISOString() } })).status, 400);
  assert.equal((await call(u.id, base, { method: "POST", body: { note: "x", occurredAt: new Date(Date.now() + 30_000).toISOString() } })).status, 201);
});

test("paging respects pageSize", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  for (const n of ["a", "b", "c"]) await addCardNote(u.id, card.id, { note: n }, WEB);
  const { data } = (await (await call(u.id, `/cards/${card.id}/events?pageSize=2&page=2`)).json()) as any;
  assert.equal(data.total, 3);
  assert.equal(data.items.length, 1);
});

test("addCardNote tolerates 30s of clock skew, not 5 minutes", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  assert.ok(await addCardNote(u.id, card.id, { note: "ok", occurredAt: new Date(Date.now() + 30_000) }, WEB));
  await assert.rejects(addCardNote(u.id, card.id, { note: "no", occurredAt: new Date(Date.now() + 300_000) }, WEB), ValidationError);
});

test("POST /cards/import records events with source import", async () => {
  const u = await makeUser();
  const res = await call(u.id, "/cards/import", { method: "POST", body: { rows: [{ name: "Imported" }] } });
  assert.equal(res.status, 200);
  const ev = await db.select().from(cardEvents).where(eq(cardEvents.userId, u.id));
  assert.deepEqual(ev.map((e) => [e.type, e.source]), [["created", "import"]]);
});

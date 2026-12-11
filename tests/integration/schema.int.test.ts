import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { cardEvents, mcpAuditLog, mcpGrants } from "../../drizzle/schema.js";
import { db } from "../../db.js";
import { env } from "../../src/config/env.js";
import { closeDb, assertLocalDb, assertLocalUrl, makeCard, makeUser, resetDb } from "./helpers.js";

// drizzle wraps driver errors in DrizzleQueryError; the postgres error (with .code) is its cause.
async function pgCode(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e: any) {
    return e.code ?? e.cause?.code;
  }
  return undefined;
}

const grant = (userId: number, over: Partial<typeof mcpGrants.$inferInsert> = {}) => ({
  userId,
  clientId: "https://claude.ai/oauth/client",
  permissions: ["read"],
  status: "active",
  ...over,
});

before(resetDb);
after(async () => {
  await resetDb();
  await closeDb();
});

test("does not load .env secrets under NODE_ENV=test", () => {
  assert.equal(env.CLERK_SECRET_KEY, undefined);
});

test("refuses non-local db", () => {
  assertLocalDb();
  const saved = process.env.DATABASE_URL;
  try {
    process.env.DATABASE_URL = "postgres://u:p@db.abcdefgh.supabase.co:5432/postgres";
    assert.throws(assertLocalDb, /non-local/);
  } finally {
    process.env.DATABASE_URL = saved;
  }
  assert.throws(() => assertLocalUrl(undefined), /missing/);
});

test("event cannot reference another user's card", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const card = await makeCard(a.id);
  const ev = { type: "created", source: "web" };
  assert.equal(await pgCode(db.insert(cardEvents).values({ ...ev, cardId: card.id, userId: b.id })), "23503");
  await db.insert(cardEvents).values({ ...ev, cardId: card.id, userId: a.id });
});

test("event type, source and size limits are checked", async () => {
  const u = await makeUser();
  const card = await makeCard(u.id);
  const ok = { cardId: card.id, userId: u.id, type: "note", source: "mcp" };
  assert.equal(await pgCode(db.insert(cardEvents).values({ ...ok, type: "bogus" })), "23514");
  assert.equal(await pgCode(db.insert(cardEvents).values({ ...ok, source: "bogus" })), "23514");
  assert.equal(await pgCode(db.insert(cardEvents).values({ ...ok, note: "x".repeat(2001) })), "23514");
  assert.equal(await pgCode(db.insert(cardEvents).values({ ...ok, changes: { big: "x".repeat(8200) } })), "23514");
  await db.insert(cardEvents).values({ ...ok, note: "x".repeat(2000), changes: { a: { from: 1, to: 2 } } });
});

test("grant permissions are checked", async () => {
  const u = await makeUser();
  assert.equal(await pgCode(db.insert(mcpGrants).values(grant(u.id, { permissions: ["read", "admin"] }))), "23514");
  await db.insert(mcpGrants).values(grant(u.id, { permissions: ["read", "write", "delete", "lookups"] }));
});

test("revoked status needs revoked_at", async () => {
  const u = await makeUser();
  assert.equal(
    await pgCode(db.insert(mcpGrants).values(grant(u.id, { status: "revoked", revokedAt: null }))),
    "23514",
  );
  assert.equal(await pgCode(db.insert(mcpGrants).values(grant(u.id, { status: "active", revokedAt: new Date() }))), "23514");
  assert.equal(await pgCode(db.insert(mcpGrants).values(grant(u.id, { status: "banned" }))), "23514");
  await db.insert(mcpGrants).values(grant(u.id, { status: "revoked", revokedAt: new Date() }));
});

test("one grant per user and client", async () => {
  const u = await makeUser();
  await db.insert(mcpGrants).values(grant(u.id));
  assert.equal(await pgCode(db.insert(mcpGrants).values(grant(u.id))), "23505");
});

test("audit outcome is checked", async () => {
  const u = await makeUser();
  const row = { userId: u.id, clientId: "c", tool: "list_cards", permissionsRequired: ["read"], requestId: "r1" };
  assert.equal(await pgCode(db.insert(mcpAuditLog).values({ ...row, outcome: "bogus" })), "23514");
  await db.insert(mcpAuditLog).values({ ...row, outcome: "started" });
});

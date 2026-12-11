import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db.js";
import { mcpGrants, notifications } from "../../drizzle/schema.js";
import { McpAuthError, type ClientInfo, type VerifiedToken } from "../../src/mcp/types.js";
import { resolveDbUser } from "../../src/services/userService.js";
import {
  listGrants, missingPermissions, resolveGrant, restoreGrant, revokeGrant, updateGrantPermissions,
} from "../../src/mcp/grants.js";
import { closeDb, makeUser, resetDb } from "./helpers.js";

const CLIENT = "https://claude.ai/oauth/client";
const info = (over: Partial<ClientInfo> = {}) => async (): Promise<ClientInfo> => ({
  name: "Claude", verifiedDomain: "claude.ai", redirectDomain: "claude.ai", ...over,
});
const tok = (clerkUserId: string, issuedAt: Date, clientId = CLIENT): VerifiedToken => ({ clerkUserId, clientId, issuedAt });
const notes = (userId: number) => db.select().from(notifications).where(eq(notifications.userId, userId));
const revokedBy = (e: unknown) => e instanceof McpAuthError && e.reason === "revoked";
const blockedBy = (e: unknown) => e instanceof McpAuthError && e.reason === "blocked";

before(resetDb);
after(async () => {
  await resetDb();
  await closeDb();
});

test("new connection gets defaults and one notification", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  assert.deepEqual(g.permissions, ["read", "write", "lookups"]);
  assert.equal(g.status, "active");
  assert.equal(g.clientName, "Claude");
  assert.equal(g.clientVerifiedDomain, "claude.ai");
  const n = await notes(u.id);
  assert.equal(n.length, 1);
  assert.equal(n[0].type, "mcp_connected");
  assert.equal(n[0].title, "claude.ai connected to your Cortinho account");
  assert.equal(n[0].body, "Review its permissions.");
  assert.equal(n[0].url, "/dashboard/settings#connected-apps");
  await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  assert.equal((await notes(u.id)).length, 1, "second call does not notify");
});

test("token issued before revoke is rejected", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  await revokeGrant(u.id, g.id);
  await assert.rejects(resolveGrant(u.id, tok(u.clerkId, new Date(Date.now() - 60_000)), info()), blockedBy);
});

test("token issued at the same instant as revoke is rejected", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  await revokeGrant(u.id, g.id);
  const [row] = await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id));
  await assert.rejects(resolveGrant(u.id, tok(u.clerkId, row.revokedAt!), info()), blockedBy);
});

// Pins the `iat <= tokens_valid_after` boundary: only reachable after Allow again, when the status check no longer fires.
test("after Allow again, a token issued exactly at tokens_valid_after is rejected, one second later is accepted", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  await revokeGrant(u.id, g.id);
  await restoreGrant(u.id, g.id);
  const [row] = await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id)); // re-read: the exact stored value
  const at = row.tokensValidAfter!;
  await assert.rejects(resolveGrant(u.id, tok(u.clerkId, new Date(at.getTime())), info()), revokedBy);
  await assert.rejects(resolveGrant(u.id, tok(u.clerkId, new Date(at.getTime() - 1)), info()), revokedBy);
  const ok = await resolveGrant(u.id, tok(u.clerkId, new Date(at.getTime() + 1_000)), info());
  assert.equal(ok.status, "active");
});

test("a fresh token does not reactivate a revoked grant; Allow again keeps reduced permissions", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  await updateGrantPermissions(u.id, g.id, ["read"]);
  await revokeGrant(u.id, g.id);
  await assert.rejects(resolveGrant(u.id, tok(u.clerkId, new Date(Date.now() + 5_000)), info()), blockedBy);
  const [row] = await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id));
  assert.equal(row.status, "revoked");
  assert.ok(row.revokedAt);
  assert.deepEqual((await notes(u.id)).map((n) => n.type), ["mcp_connected"], "no reconnect notification");
  const back = (await restoreGrant(u.id, g.id))!;
  assert.deepEqual(back.permissions, ["read"]);
  assert.equal(back.status, "active");
  assert.equal(back.revokedAt, null);
  assert.ok(back.tokensValidAfter);
  const again = await resolveGrant(u.id, tok(u.clerkId, new Date(Date.now() + 5_000)), info());
  assert.deepEqual(again.permissions, ["read"]);
  assert.deepEqual((await notes(u.id)).map((n) => n.type), ["mcp_connected"], "restore does not notify");
});

test("a blocked call does not bump last_used_at", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  await revokeGrant(u.id, g.id);
  await assert.rejects(resolveGrant(u.id, tok(u.clerkId, new Date(Date.now() + 5_000)), info()), blockedBy);
  const [row] = await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id));
  assert.equal(row.lastUsedAt, null);
});

test("restoreGrant is scoped by user and idempotent on an active grant", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const g = await resolveGrant(a.id, tok(a.clerkId, new Date()), info());
  await revokeGrant(a.id, g.id);
  assert.equal(await restoreGrant(b.id, g.id), null);
  assert.equal((await listGrants(a.id))[0].status, "revoked");
  assert.equal((await restoreGrant(a.id, g.id))!.status, "active");
  const twice = (await restoreGrant(a.id, g.id))!;
  assert.equal(twice.status, "active");
  assert.equal(await restoreGrant(a.id, 99999999), null);
});

test("new client id is a separate grant with defaults", async () => {
  const u = await makeUser();
  const a = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  await updateGrantPermissions(u.id, a.id, ["read"]);
  const b = await resolveGrant(u.id, tok(u.clerkId, new Date(), "https://other.app/c"), info({ verifiedDomain: "other.app" }));
  assert.notEqual(a.id, b.id);
  assert.deepEqual(b.permissions, ["read", "write", "lookups"]);
  assert.equal((await listGrants(u.id)).length, 2);
});

test("updateGrantPermissions keeps read, dedupes, rejects unknown values", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  assert.deepEqual((await updateGrantPermissions(u.id, g.id, ["write"]))!.permissions, ["read", "write"]);
  assert.deepEqual((await updateGrantPermissions(u.id, g.id, ["delete", "delete", "read"]))!.permissions, ["read", "delete"]);
  await assert.rejects(updateGrantPermissions(u.id, g.id, ["admin" as never]));
});

test("user B cannot update or revoke user A's grant", async () => {
  const a = await makeUser();
  const b = await makeUser();
  const g = await resolveGrant(a.id, tok(a.clerkId, new Date()), info());
  assert.equal(await updateGrantPermissions(b.id, g.id, ["read"]), null);
  assert.equal(await revokeGrant(b.id, g.id), false);
  const [row] = await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id));
  assert.deepEqual(row.permissions, ["read", "write", "lookups"]);
  assert.equal(row.status, "active");
  assert.equal(await revokeGrant(a.id, g.id), true);
});

test("unknown clerk user gets a db row", async () => {
  const clerkId = "user_never_seen_before";
  const id = await resolveDbUser(clerkId);
  const g = await resolveGrant(id, tok(clerkId, new Date()), info());
  assert.equal(g.userId, id);
  assert.equal(g.status, "active");
});

test("parallel first calls create one grant and one notification", async () => {
  const u = await makeUser();
  const calls = Array.from({ length: 5 }, () => resolveGrant(u.id, tok(u.clerkId, new Date()), info()));
  const grants = await Promise.all(calls);
  assert.equal(new Set(grants.map((g) => g.id)).size, 1);
  assert.equal((await listGrants(u.id)).length, 1);
  assert.equal((await notes(u.id)).length, 1);
});

test("parallel calls on a revoked grant all stay blocked", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  await revokeGrant(u.id, g.id);
  const t = tok(u.clerkId, new Date(Date.now() + 5_000));
  const r = await Promise.allSettled(Array.from({ length: 5 }, () => resolveGrant(u.id, t, info())));
  assert.ok(r.every((x) => x.status === "rejected" && blockedBy(x.reason)));
  assert.equal((await listGrants(u.id))[0].status, "revoked");
});

test("client name is sanitized; title prefers verified domain, then name, then fallback", async () => {
  const u = await makeUser();
  const evil = "  Evil\u0000\u001b[31m\n" + "x".repeat(200);
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date(), "dcr-1"), info({ name: evil, verifiedDomain: null }));
  assert.ok(g.clientName!.length <= 100);
  assert.ok(!/[\u0000-\u001f\u007f]/.test(g.clientName!));
  assert.ok(g.clientName!.startsWith("Evil"));
  const u2 = await makeUser();
  await resolveGrant(u2.id, tok(u2.clerkId, new Date(), "dcr-2"), info({ name: null, verifiedDomain: null }));
  const u3 = await makeUser();
  await resolveGrant(u3.id, tok(u3.clerkId, new Date(), "dcr-3"), info({ name: "Cursor", verifiedDomain: null }));
  assert.ok((await notes(u.id))[0].title.startsWith("Evil"));
  assert.equal((await notes(u2.id))[0].title, "An AI app connected to your Cortinho account");
  assert.equal((await notes(u3.id))[0].title, "Cursor connected to your Cortinho account");
});

test("last_used_at is bumped at most once a minute", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  const stamp = async () => (await db.select().from(mcpGrants).where(eq(mcpGrants.id, g.id)))[0].lastUsedAt;
  assert.equal(await stamp(), null);
  await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  const first = await stamp();
  assert.ok(first);
  await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  assert.equal((await stamp())!.getTime(), first.getTime());
  await db.execute(sql`UPDATE mcp_grants SET last_used_at = now() - interval '2 minutes' WHERE id = ${g.id}`);
  await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  assert.ok((await stamp())!.getTime() > Date.now() - 10_000);
});

test("missingPermissions lists what the grant lacks", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
  assert.deepEqual(missingPermissions(g, ["read", "delete"]), ["delete"]);
  assert.deepEqual(missingPermissions(g, ["read", "write"]), []);
});

test("pre-revoke token stays rejected after Allow again", async () => {
  const u = await makeUser();
  const t1 = tok(u.clerkId, new Date(Date.now() - 60_000));
  const g = await resolveGrant(u.id, t1, info());
  await resolveGrant(u.id, t1, info()); // T1 works while active
  await revokeGrant(u.id, g.id);
  await assert.rejects(resolveGrant(u.id, t1, info()), blockedBy);
  await restoreGrant(u.id, g.id);
  await assert.rejects(resolveGrant(u.id, t1, info()), revokedBy);
  const fresh = await resolveGrant(u.id, tok(u.clerkId, new Date(Date.now() + 5_000)), info());
  assert.equal(fresh.status, "active");
});

test("a failing notification does not fail the call", async () => {
  await db.execute(sql`CREATE OR REPLACE FUNCTION test_fail_notify() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'boom'; END $$ LANGUAGE plpgsql`);
  await db.execute(sql`CREATE TRIGGER test_fail_notify BEFORE INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION test_fail_notify()`);
  try {
    const u = await makeUser();
    const g = await resolveGrant(u.id, tok(u.clerkId, new Date()), info());
    assert.equal(g.status, "active");
    assert.equal((await notes(u.id)).length, 0);
  } finally {
    await db.execute(sql`DROP TRIGGER test_fail_notify ON notifications`);
    await db.execute(sql`DROP FUNCTION test_fail_notify()`);
  }
});

test("client name: bidi/zero-width stripped, capped at 100 code points", async () => {
  const u = await makeUser();
  const g = await resolveGrant(u.id, tok(u.clerkId, new Date(), "dcr-bidi"), info({ name: "  ‮gnirtS​ ok  ", verifiedDomain: null }));
  assert.equal(g.clientName, "gnirtS ok");
  const emoji = "😀".repeat(150);
  const g2 = await resolveGrant(u.id, tok(u.clerkId, new Date(), "dcr-emoji"), info({ name: emoji, verifiedDomain: null }));
  assert.equal(Array.from(g2.clientName!).length, 100);
  assert.ok(!g2.clientName!.includes("�"));
});

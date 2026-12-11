import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { sealedPriceHistory, sealedProducts, users } from "../../drizzle/schema.js";
import { updateProfile } from "../../src/services/profileService.js";
import { logSealedPrice } from "../../src/services/sealedService.js";
import { closeDb, makeSealed, makeUser, resetDb } from "./helpers.js";

before(resetDb);
beforeEach(resetDb);
after(closeDb);

test("updateProfile rejects a taken username case-insensitively", async () => {
  const a = await makeUser();
  const b = await makeUser();
  await db.update(users).set({ username: "taken_name" }).where(eq(users.id, a.id));

  assert.deepEqual(await updateProfile(b.id, { username: "TAKEN_Name" }), { error: "username_taken" });
  // own row is not a conflict, and the slug is stored lowercased
  const own = await updateProfile(a.id, { username: "Taken_Name", bio: "hi" });
  assert.ok(!("error" in own));
  assert.equal(own.username, "taken_name");
});

test("logSealedPrice returns null for another user's product and writes nothing", async () => {
  const owner = await makeUser();
  const other = await makeUser();
  const p = await makeSealed(owner.id, { currentValue: "10.00" });

  assert.equal(await logSealedPrice(other.id, p.id, 99, "manual"), null);
  assert.equal((await db.select().from(sealedPriceHistory)).length, 0);
  const [row] = await db.select().from(sealedProducts).where(eq(sealedProducts.id, p.id));
  assert.equal(row.currentValue, "10.00");

  await db.update(sealedProducts).set({ deletedAt: new Date() }).where(eq(sealedProducts.id, p.id));
  assert.equal(await logSealedPrice(owner.id, p.id, 99, "manual"), null);
});

test("logSealedPrice updates currentValue", async () => {
  const u = await makeUser();
  const p = await makeSealed(u.id);

  const entry = await logSealedPrice(u.id, p.id, 42.5, "pricecharting", "note");
  assert.equal(entry?.value, "42.50");
  assert.equal(entry?.source, "pricecharting");
  assert.equal(entry?.note, "note");
  const [row] = await db.select().from(sealedProducts).where(eq(sealedProducts.id, p.id));
  assert.equal(row.currentValue, "42.50");
});

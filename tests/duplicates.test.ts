import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_KEY_WAITERS, keyBusy, pendingKeyCount, withKeyLock } from "../src/mcp/duplicates.js";

test("key waiter count caps at MAX_KEY_WAITERS, survives rejection, and the map empties", async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const calls: Promise<unknown>[] = [];
  for (let i = 0; i < MAX_KEY_WAITERS; i++) {
    assert.equal(keyBusy("k"), false);
    calls.push(withKeyLock("k", async () => { await gate; if (i === 1) throw new Error("boom"); }));
  }
  assert.equal(keyBusy("k"), true);
  assert.equal(keyBusy("other"), false); // per key
  open();
  const rs = await Promise.allSettled(calls);
  assert.equal(rs.filter((r) => r.status === "rejected").length, 1);
  await new Promise((r) => setImmediate(r)); // let the settle bookkeeping run
  assert.equal(keyBusy("k"), false);
  assert.equal(pendingKeyCount(), 0);
});

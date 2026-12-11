import { test } from "node:test";
import assert from "node:assert/strict";
import { allTools, money } from "../src/mcp/registry.js";

test("money converts numeric strings", () => {
  assert.equal(money("12.50"), 12.5);
  assert.equal(money(7), 7);
  assert.equal(money(null), null);
  assert.equal(money(undefined), null);
  assert.equal(money("not a number"), null);
});

// Identity always comes from the token (McpContext), never from tool arguments.
test("no tool input has an identity field", () => {
  for (const t of allTools()) {
    for (const key of Object.keys(t.input.shape)) {
      assert.doesNotMatch(key, /^(user_?id|dbUserId|clerkId)$/i, `${t.name}.${key}`);
    }
  }
});

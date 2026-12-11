import { test } from "node:test";
import assert from "node:assert/strict";
import { PERMISSIONS, DEFAULT_PERMISSIONS, McpAuthError } from "../src/mcp/types.js";

test("default permissions exclude delete", () => {
  assert.deepEqual(DEFAULT_PERMISSIONS, ["read", "write", "lookups"]);
});

test("PERMISSIONS lists every permission", () => {
  assert.deepEqual(PERMISSIONS, ["read", "write", "delete", "lookups"]);
});

test("McpAuthError carries its reason", () => {
  const e = new McpAuthError("x", "revoked");
  assert.equal(e.reason, "revoked");
  assert.ok(e instanceof Error);
});

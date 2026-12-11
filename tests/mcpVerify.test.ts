import { test } from "node:test";
import assert from "node:assert/strict";
import { env } from "../src/config/env.js";
import { McpAuthError } from "../src/mcp/types.js";
import { audienceIs, bearerToken, isClerkOutage, verifyMcpToken } from "../src/mcp/verifyToken.js";

test("bearer scheme is case-insensitive; other headers have no token", () => {
  assert.equal(bearerToken("Bearer abc"), "abc");
  assert.equal(bearerToken("bearer abc"), "abc");
  assert.equal(bearerToken("BEARER   abc "), "abc");
  assert.equal(bearerToken("Basic abc"), null);
  assert.equal(bearerToken("Bearer"), null);
  assert.equal(bearerToken("Bearer a b"), null);
  assert.equal(bearerToken(undefined), null);
});

test("missing or non-Bearer header is McpAuthError missing (no Clerk call)", async () => {
  for (const h of [undefined, "", "Basic abc", "Bearer"]) {
    await assert.rejects(verifyMcpToken(h), (e) => e instanceof McpAuthError && e.reason === "missing");
  }
});

test("lowercase bearer gets past the scheme check", async () => {
  // With no resource URL configured the next step (building the Clerk client) throws a plain Error, not "missing".
  const saved = env.MCP_RESOURCE_URL;
  env.MCP_RESOURCE_URL = undefined;
  try {
    await assert.rejects(verifyMcpToken("bearer xyz"), (e) => !(e instanceof McpAuthError && e.reason === "missing"));
  } finally {
    env.MCP_RESOURCE_URL = saved;
  }
});

test("audience must equal the resource URL", () => {
  const r = "https://api.example.test/mcp";
  assert.ok(audienceIs(r, r));
  assert.ok(audienceIs([r], r));
  assert.ok(!audienceIs([r, "https://other.test"], r));
  assert.ok(!audienceIs(["https://other.test", r], r));
  assert.ok(!audienceIs("https://api.example.test/mcp/", r));
  assert.ok(!audienceIs(undefined, r));
  assert.ok(!audienceIs([], r));
});

test("Clerk key-load and network failures are outages; bad tokens are not", () => {
  for (const m of [
    "Failed to load JWKS from Clerk Backend or Frontend API. (code=token-verification-failed, status=n/a)",
    "Error loading Clerk JWKS from https://api.clerk.com/v1/jwks with code=500 (code=token-verification-failed, status=n/a)",
    "The JWKS endpoint did not contain any signing keys. Contact support@clerk.com.",
    "fetch failed",
    "connect ECONNREFUSED 1.2.3.4:443",
    `Unexpected token '<', "<html><h"... is not valid JSON`,
    "Unexpected end of JSON input",
  ]) assert.ok(isClerkOutage(m), m);
  for (const m of [
    "Unable to find a signing key in JWKS that matches the kid='x' of the provided session token.",
    "JWT signature is invalid.",
    "Invalid JWT form. A JWT consists of three parts separated by dots.",
    "Invalid JWT form. The header, payload, or signature could not be decoded.",
    "Invalid JWT form. The header and payload must be JSON objects.",
    "Token expired",
    "",
  ]) assert.ok(!isClerkOutage(m), m);
});

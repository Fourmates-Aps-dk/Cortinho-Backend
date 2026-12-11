import { test } from "node:test";
import assert from "node:assert/strict";
import { envSchema } from "../src/config/env.js";
import { listCardsSchema } from "../src/services/cardService.js";

const base = {
  DATABASE_URL: "postgres://localhost/x", CLERK_INSTANCE: "clerk.example.test", CLERK_WEBHOOK_SECRET: "x",
  MCP_ENABLED: "true", MCP_RESOURCE_URL: "https://api.example.test/mcp", CLERK_SECRET_KEY: "x", CLERK_PUBLISHABLE_KEY: "x",
};

test("MCP in production requires MCP_ALLOWED_USERS or MCP_PUBLIC=true", () => {
  const prod = envSchema.safeParse({ ...base, NODE_ENV: "production" });
  assert.ok(!prod.success && prod.error.issues.some((i) => i.path[0] === "MCP_ALLOWED_USERS"));
  assert.ok(envSchema.safeParse({ ...base, NODE_ENV: "production", MCP_ALLOWED_USERS: "1,2" }).success);
  assert.ok(!envSchema.safeParse({ ...base, NODE_ENV: "production", MCP_PUBLIC: "false" }).success);
  assert.ok(envSchema.safeParse({ ...base, NODE_ENV: "production", MCP_PUBLIC: "true" }).success);
  assert.ok(envSchema.safeParse({ ...base, NODE_ENV: "production", MCP_PUBLIC: "true", MCP_ALLOWED_USERS: "1" }).success);
  assert.ok(envSchema.safeParse({ ...base, NODE_ENV: "development" }).success);
  assert.ok(envSchema.safeParse({ ...base, NODE_ENV: "production", MCP_ENABLED: "false" }).success);
});

test("REST ?graded= accepts strings and booleans", () => {
  assert.equal(listCardsSchema.parse({ graded: "true" }).graded, true);
  assert.equal(listCardsSchema.parse({ graded: "false" }).graded, false);
  assert.equal(listCardsSchema.parse({ graded: true }).graded, true);
  assert.equal(listCardsSchema.parse({}).graded, undefined);
  assert.ok(!listCardsSchema.safeParse({ graded: "maybe" }).success);
});

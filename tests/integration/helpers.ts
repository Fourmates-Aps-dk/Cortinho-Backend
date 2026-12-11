import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { eq, sql } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, mcpGrants, sealedProducts, users, type NewCard } from "../../drizzle/schema.js";
import { env, type Env } from "../../src/config/env.js";
import { createApp } from "../../src/app.js";
import type { CreateCardInput } from "../../src/services/cardService.js";
import { listGrants } from "../../src/mcp/grants.js";
import type { McpContext, ToolPolicy } from "../../src/mcp/registry.js";
import type { Permission } from "../../src/mcp/types.js";

/** Throws unless the URL points at this machine (a missing URL is refused too). */
export function assertLocalUrl(url: string | undefined): void {
  let host: string;
  try {
    host = new URL(url ?? "").hostname;
  } catch {
    throw new Error("Refusing to run: DATABASE_URL is missing or not a valid URL");
  }
  if (host !== "localhost" && host !== "127.0.0.1") {
    throw new Error(`Refusing to run against non-local database host "${host}"`);
  }
}

/** Throws unless DATABASE_URL points at this machine. Every helper calls it first. */
export function assertLocalDb(): void {
  assertLocalUrl(process.env.DATABASE_URL);
}

/** Empties every table this schema owns (lookup tables grading_companies/platforms are kept). */
export async function resetDb(): Promise<void> {
  assertLocalDb();
  await db.execute(sql`TRUNCATE TABLE
    card_events, mcp_audit_log, mcp_grants, price_history, transactions,
    sealed_price_history, sealed_products, notifications, push_subscriptions,
    psa_cert_cache, cgc_cert_cache, cards, users
    RESTART IDENTITY CASCADE`);
}

export async function makeUser(
  overrides: Partial<{ clerkId: string; currency: string }> = {},
): Promise<{ id: number; clerkId: string }> {
  assertLocalDb();
  const clerkId = overrides.clerkId ?? `user_${randomUUID()}`;
  const [row] = await db
    .insert(users)
    .values({ clerkId, email: `${clerkId}@test.local`, currency: overrides.currency ?? "USD" })
    .returning({ id: users.id, clerkId: users.clerkId });
  return row;
}

export async function makeCard(
  userId: number,
  overrides: Partial<CreateCardInput> = {},
): Promise<{ id: number }> {
  assertLocalDb();
  const [row] = await db
    .insert(cards)
    .values({ name: "Test Card", ...overrides, userId } as NewCard)
    .returning({ id: cards.id });
  return row;
}

export async function makeSealed(
  userId: number,
  overrides: Partial<typeof sealedProducts.$inferInsert> = {},
): Promise<{ id: number }> {
  assertLocalDb();
  const [row] = await db
    .insert(sealedProducts)
    .values({ name: "Test Box", ...overrides, userId })
    .returning({ id: sealedProducts.id });
  return row;
}

/** A tool context backed by a real, active grant row (created, or updated to these permissions). */
export async function ctxFor(
  userId: number,
  permissions: Permission[],
  opts: { clientId?: string; clientName?: string } = {},
): Promise<McpContext> {
  assertLocalDb();
  const clientId = opts.clientId ?? "test-client";
  await db
    .insert(mcpGrants)
    .values({ userId, clientId, clientName: opts.clientName, permissions, status: "active" })
    .onConflictDoUpdate({
      target: [mcpGrants.userId, mcpGrants.clientId],
      set: { permissions, status: "active", revokedAt: null, tokensValidAfter: null, ...(opts.clientName && { clientName: opts.clientName }) },
    });
  const grant = (await listGrants(userId)).find((g) => g.clientId === clientId)!;
  const [u] = await db.select({ clerkId: users.clerkId, currency: users.currency }).from(users).where(eq(users.id, userId));
  return {
    dbUserId: userId,
    clerkUserId: u.clerkId,
    grant,
    currency: u.currency,
    requestId: randomUUID(),
    signal: new AbortController().signal,
  };
}

/** Closes the connection pool so the test process can exit. */
export async function closeDb(): Promise<void> {
  await db.$client.end();
}

/**
 * Runs `fn` with `env` fields overridden, then restores them (in `finally`, so a failing test can't leak).
 * `env` is the one parsed object every module imports, so mutating it is how tests flip MCP_ENABLED etc.
 * Always use this instead of assigning to `env` directly, and don't run tests that use it concurrently
 * (`pnpm test:int` runs with --test-concurrency=1; keep the tests in a file sequential).
 * Code that reads `process.env` directly (e.g. @clerk/mcp-tools) is not affected.
 */
export async function withEnv<T>(overrides: Partial<Env>, fn: () => Promise<T> | T): Promise<T> {
  const e = env as Record<string, unknown>;
  const saved = Object.keys(overrides).map((k) => [k, k in e, e[k]] as const);
  Object.assign(e, overrides);
  try {
    return await fn();
  } finally {
    for (const [k, had, v] of saved) {
      if (had) e[k] = v;
      else delete e[k];
    }
  }
}

/** Starts the real app on an ephemeral port. */
export async function startApp(
  opts: Parameters<typeof createApp>[0] = {},
): Promise<{ url: string; close(): Promise<void> }> {
  const server = createApp(opts).listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => server.once("listening", resolve).once("error", reject));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

/** REST auth stand-in for createApp({ restAuthStub }): the `x-test-user` header is the DB user id. */
export const testAuthStub: NonNullable<Parameters<typeof createApp>[0]>["restAuthStub"] = (req, res, next) => {
  const id = Number(req.headers["x-test-user"]);
  if (!Number.isInteger(id)) {
    res.status(401).json({ ok: false, error: { code: "UNAUTHORIZED", message: "no test user" } });
    return;
  }
  req.dbUserId = id;
  req.userId = `test_${id}`;
  next();
};

/** A tool policy without its optional annotation hints, for asserting permissions and destructiveness only. */
export const policyShape = (p?: ToolPolicy) => ({ permissions: p?.permissions, destructive: p?.destructive });

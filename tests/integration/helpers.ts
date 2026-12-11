import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, users, type NewCard } from "../../drizzle/schema.js";
import type { CreateCardInput } from "../../src/services/cardService.js";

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

/** Closes the connection pool so the test process can exit. */
export async function closeDb(): Promise<void> {
  await db.$client.end();
}

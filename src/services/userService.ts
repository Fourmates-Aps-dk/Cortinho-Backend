import { eq } from "drizzle-orm";
import { cache } from "../cache/index.js";
import { db } from "../../db.js";
import { users } from "../../drizzle/schema.js";
import { logger } from "../logger/index.js";

/** Clerk user id -> internal DB user id. Creates the row if the Clerk webhook hasn't fired yet. */
export async function resolveDbUser(clerkId: string): Promise<number> {
  const cacheKey = `clerk:${clerkId}:dbUserId`;
  const hit = await cache.get<number>(cacheKey);
  if (hit !== null) return hit;

  let user = await db.query.users.findFirst({
    where:   eq(users.clerkId, clerkId),
    columns: { id: true },
  });

  // Fallback upsert: Clerk webhook may not have fired yet (first login, dev env).
  if (!user) {
    logger.info({ clerkId }, "DB user not found — creating via auth fallback upsert");
    const [inserted] = await db
      .insert(users)
      .values({ clerkId, email: `${clerkId}@unknown.clerk` })
      .onConflictDoUpdate({ target: users.clerkId, set: { updatedAt: new Date() } })
      .returning({ id: users.id });
    user = inserted;
  }

  await cache.set(cacheKey, user.id, 300);
  return user.id;
}

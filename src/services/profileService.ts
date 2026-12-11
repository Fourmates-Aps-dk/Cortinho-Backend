import { z } from "zod";
import { and, eq, ne, sql } from "drizzle-orm";
import { db } from "../../db.js";
import { users } from "../../drizzle/schema.js";
import { cache, CacheKey } from "../cache/index.js";

export const updateProfileSchema = z.object({
  firstName:     z.string().max(128).optional(),
  lastName:      z.string().max(128).optional(),
  currency:      z.enum(["USD", "EUR", "GBP", "DKK"]).optional(),
  username:      z.string().min(3).max(40).regex(/^[a-zA-Z0-9_-]+$/, "Letters, numbers, _ or - only").optional().nullable(),
  profilePublic: z.boolean().optional(),
  showValues:    z.boolean().optional(),
  bio:           z.string().max(300).optional().nullable(),
  avatarUrl:     z.string().url().max(500).optional().nullable(),
});

export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

export async function getProfile(userId: number) {
  const cacheKey = CacheKey.userProfile(userId);
  const hit = await cache.get(cacheKey);
  if (hit) return hit as NonNullable<Awaited<ReturnType<typeof fetchProfile>>>;

  const user = await fetchProfile(userId);
  if (user) await cache.set(cacheKey, user, 300);
  return user ?? null;
}

function fetchProfile(userId: number) {
  return db.query.users.findFirst({
    where:   eq(users.id, userId),
    columns: { id: true, clerkId: true, email: true, firstName: true, lastName: true, role: true, currency: true, username: true, profilePublic: true, showValues: true, bio: true, avatarUrl: true, createdAt: true },
  });
}

const isUniqueViolation = (e: unknown): boolean =>
  (e as { code?: string })?.code === "23505" || (e as { cause?: { code?: string } })?.cause?.code === "23505";

export async function updateProfile(userId: number, input: UpdateProfileInput) {
  const body = { ...input };

  if (body.username) {
    const slug = body.username.toLowerCase();
    const conflict = await db.query.users.findFirst({
      where: and(sql`LOWER(${users.username}) = ${slug}`, ne(users.id, userId)),
      columns: { id: true },
    });
    if (conflict) return { error: "username_taken" as const };
    body.username = slug;
  }

  try {
    const [updated] = await db
      .update(users)
      .set({ ...body, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning();
    await cache.del(CacheKey.userProfile(userId));
    return updated;
  } catch (e) {
    if (body.username && isUniqueViolation(e)) return { error: "username_taken" as const };
    throw e;
  }
}

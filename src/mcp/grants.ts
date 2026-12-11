// Per-user, per-client connection grants: the real authority for an MCP connection (spec §7.3).
// Clerk JWTs can't be revoked, so revoke marks the grant and tokens with iat <= revoked_at are rejected.
// Read from the DB on every call; never cached.

import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db.js";
import { mcpGrants } from "../../drizzle/schema.js";
import { logger } from "../logger/index.js";
import { cleanName } from "../utils/cleanName.js";
import { notify } from "../services/notificationService.js";
import { DEFAULT_PERMISSIONS, McpAuthError, PERMISSIONS } from "./types.js";
import type { ClientInfo, Permission, VerifiedToken } from "./types.js";
import { describeClient } from "./verifyToken.js";

export type Grant = {
  id: number;
  userId: number;
  clientId: string;
  clientName: string | null;
  clientVerifiedDomain: string | null;
  clientRedirectDomain: string | null;
  permissions: Permission[];
  status: "active" | "revoked";
  revokedAt: Date | null;
  tokensValidAfter: Date | null;
  createdAt: Date;
  lastUsedAt: Date | null;
};

type Row = typeof mcpGrants.$inferSelect;

const toGrant = (r: Row): Grant => ({
  id: r.id,
  userId: r.userId,
  clientId: r.clientId,
  clientName: r.clientName,
  clientVerifiedDomain: r.clientVerifiedDomain,
  clientRedirectDomain: r.clientRedirectDomain,
  permissions: r.permissions as Permission[],
  status: r.status as Grant["status"],
  revokedAt: r.revokedAt,
  tokensValidAfter: r.tokensValidAfter,
  createdAt: r.createdAt,
  lastUsedAt: r.lastUsedAt,
});

const findGrant = async (userId: number, clientId: string) =>
  (await db.select().from(mcpGrants).where(and(eq(mcpGrants.userId, userId), eq(mcpGrants.clientId, clientId))).limit(1))[0];

/** Best-effort: a failed notification must not fail the MCP call. */
async function tell(userId: number, g: Row) {
  // A verified domain is more trustworthy than a self-chosen name, so it goes first.
  const who = g.clientVerifiedDomain?.slice(0, 100) || g.clientName || "An AI app";
  try {
    await notify(userId, {
      type: "mcp_connected",
      title: `${who} connected to your Cortinho account`,
      body: "Review its permissions.",
      url: "/dashboard/settings#connected-apps",
    });
  } catch (err) {
    logger.error({ err, userId }, "mcp grant notification failed");
  }
}

export const BLOCKED_MESSAGE =
  "This app was disconnected from your Cortinho account. To use it again, open Cortinho → Settings → Connected apps and choose Allow again.";

export async function resolveGrant(
  dbUserId: number,
  token: VerifiedToken,
  describe: (clientId: string) => Promise<ClientInfo> = describeClient,
): Promise<Grant> {
  let row = await findGrant(dbUserId, token.clientId);

  if (!row) {
    const c = await describe(token.clientId);
    const [inserted] = await db
      .insert(mcpGrants)
      .values({
        userId: dbUserId,
        clientId: token.clientId,
        clientName: cleanName(c.name),
        clientVerifiedDomain: c.verifiedDomain?.slice(0, 255) ?? null,
        clientRedirectDomain: c.redirectDomain?.slice(0, 255) ?? null,
        permissions: DEFAULT_PERMISSIONS,
        status: "active",
      })
      .onConflictDoNothing({ target: [mcpGrants.userId, mcpGrants.clientId] })
      .returning();
    if (inserted) {
      await tell(dbUserId, inserted);
      return toGrant(inserted);
    }
    row = (await findGrant(dbUserId, token.clientId))!; // lost the race: the other call created it
  }

  // Disconnected in Cortinho: stays blocked, whatever the token's age, until the user chooses Allow again (spec §7.3).
  if (row.status === "revoked") throw new McpAuthError(BLOCKED_MESSAGE, "blocked");

  // After Allow again, tokens from before the revoke are still dead: the client signs in again.
  if (row.tokensValidAfter && token.issuedAt <= row.tokensValidAfter) {
    throw new McpAuthError("This connection was signed out in Cortinho.", "revoked");
  }

  // Bump last_used_at at most once a minute, in one statement.
  const [bumped] = await db
    .update(mcpGrants)
    .set({ lastUsedAt: sql`now()` })
    .where(and(eq(mcpGrants.id, row.id), sql`(${mcpGrants.lastUsedAt} is null or ${mcpGrants.lastUsedAt} < now() - interval '60 seconds')`))
    .returning();
  return toGrant(bumped ?? row);
}

export function missingPermissions(grant: Grant, required: Permission[]): Permission[] {
  return required.filter((p) => !grant.permissions.includes(p));
}

export async function listGrants(dbUserId: number): Promise<Grant[]> {
  const rows = await db.select().from(mcpGrants).where(eq(mcpGrants.userId, dbUserId)).orderBy(mcpGrants.createdAt, mcpGrants.id);
  return rows.map(toGrant);
}

/** `read` is always kept. Throws on a value outside the four permissions. */
export async function updateGrantPermissions(
  dbUserId: number,
  grantId: number,
  permissions: Permission[],
): Promise<Grant | null> {
  const bad = permissions.find((p) => !PERMISSIONS.includes(p));
  if (bad !== undefined) throw new RangeError(`Unknown permission: ${String(bad)}`);
  const next = PERMISSIONS.filter((p) => p === "read" || permissions.includes(p));
  const [row] = await db
    .update(mcpGrants)
    .set({ permissions: next, updatedAt: new Date() })
    .where(and(eq(mcpGrants.userId, dbUserId), eq(mcpGrants.id, grantId)))
    .returning();
  return row ? toGrant(row) : null;
}

/** Sign the connection out. revoked_at uses the DB clock so it orders consistently with the checks above. */
export async function revokeGrant(dbUserId: number, grantId: number): Promise<boolean> {
  const rows = await db
    .update(mcpGrants)
    .set({ status: "revoked", revokedAt: sql`now()`, tokensValidAfter: sql`now()`, updatedAt: new Date() })
    .where(and(eq(mcpGrants.userId, dbUserId), eq(mcpGrants.id, grantId)))
    .returning({ id: mcpGrants.id });
  return rows.length > 0;
}

/** "Allow again": reactivates with the permissions the grant had; tokens_valid_after stays, so pre-revoke tokens still 401. */
export async function restoreGrant(dbUserId: number, grantId: number): Promise<Grant | null> {
  const [row] = await db
    .update(mcpGrants)
    .set({ status: "active", revokedAt: null, updatedAt: new Date() })
    .where(and(eq(mcpGrants.userId, dbUserId), eq(mcpGrants.id, grantId)))
    .returning();
  return row ? toGrant(row) : null;
}

// Per-user, per-client connection grants: the real authority for an MCP connection (spec §7.3).
// Clerk JWTs can't be revoked, so revoke marks the grant and tokens with iat <= revoked_at are rejected.
// Read from the DB on every call; never cached.

import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "../../db.js";
import { mcpGrants } from "../../drizzle/schema.js";
import { logger } from "../logger/index.js";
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

/** The name is client-controlled: strip control/format chars (bidi overrides, zero-width), cap at 100 code points, trim. */
const cleanName = (s: string | null): string | null =>
  Array.from(s?.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "") ?? "").slice(0, 100).join("").trim() || null;

const findGrant = async (userId: number, clientId: string) =>
  (await db.select().from(mcpGrants).where(and(eq(mcpGrants.userId, userId), eq(mcpGrants.clientId, clientId))).limit(1))[0];

/** Best-effort: a failed notification must not fail the MCP call. */
async function tell(userId: number, type: "mcp_connected" | "mcp_reconnected", g: Row) {
  // A verified domain is more trustworthy than a self-chosen name, so it goes first.
  const who = g.clientVerifiedDomain?.slice(0, 100) || g.clientName || "An AI app";
  try {
    await notify(userId, {
      type,
      title: `${who} ${type === "mcp_connected" ? "connected to" : "reconnected to"} your Cortinho account`,
      body: "Review its permissions.",
      url: "/dashboard/settings#connected-apps",
    });
  } catch (err) {
    logger.error({ err, userId, type }, "mcp grant notification failed");
  }
}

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
      await tell(dbUserId, "mcp_connected", inserted);
      return toGrant(inserted);
    }
    row = (await findGrant(dbUserId, token.clientId))!; // lost the race: the other call created it
  }

  if (row.status === "revoked") {
    // Only a token issued strictly after the revoke may reactivate; keeps the permissions the grant had.
    // tokens_valid_after stays set, so tokens from before the revoke are still rejected below.
    const [revived] = await db
      .update(mcpGrants)
      .set({ status: "active", revokedAt: null, updatedAt: new Date() })
      .where(and(eq(mcpGrants.id, row.id), eq(mcpGrants.status, "revoked"), lt(mcpGrants.tokensValidAfter, token.issuedAt)))
      .returning();
    if (revived) {
      await tell(dbUserId, "mcp_reconnected", revived);
      return toGrant(revived);
    }
    row = (await findGrant(dbUserId, token.clientId))!; // someone else may have reactivated it
  }

  // Every path: a token issued before the last revoke stays dead, even once the grant is active again.
  if (row.status === "revoked" || (row.tokensValidAfter && token.issuedAt <= row.tokensValidAfter)) {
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

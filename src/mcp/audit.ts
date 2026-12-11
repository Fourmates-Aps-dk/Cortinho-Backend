// Security record of every MCP call (spec §7.6). Only ids touched are stored: never arguments, tokens or card contents.
// Write tools: a `started` row committed before the handler runs, then finished. Everything else: one best-effort insert.
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db.js";
import { mcpAuditLog } from "../../drizzle/schema.js";
import { logger } from "../logger/index.js";
import type { McpContext } from "./registry.js";
import type { Permission } from "./types.js";

/** Matches the mcp_audit_outcome_check constraint. */
export type AuditOutcome = "started" | "ok" | "tool_error" | "denied" | "rate_limited" | "error";
export type AuditResult = {
  outcome: Exclude<AuditOutcome, "started">;
  errorCode?: string;
  targetIds?: Record<string, number | number[]>;
  durationMs: number;
};

const base = (ctx: McpContext, tool: string, permissions: Permission[]) => ({
  userId: ctx.dbUserId,
  grantId: ctx.grant.id,
  clientId: ctx.grant.clientId,
  tool,
  permissionsRequired: permissions,
  requestId: ctx.requestId,
});

/** A standalone autocommit insert (never inside a handler's transaction), so the row survives a crash mid-call. */
export async function auditStart(ctx: McpContext, tool: string, permissions: Permission[]): Promise<number> {
  const [row] = await db
    .insert(mcpAuditLog)
    .values({ ...base(ctx, tool, permissions), outcome: "started" })
    .returning({ id: mcpAuditLog.id });
  return row.id;
}

/** Only ever updates its own `started` row. */
export async function auditFinish(id: number, r: AuditResult): Promise<void> {
  await db
    .update(mcpAuditLog)
    .set({ outcome: r.outcome, errorCode: r.errorCode ?? null, targetIds: r.targetIds ?? null, durationMs: r.durationMs })
    .where(and(eq(mcpAuditLog.id, id), eq(mcpAuditLog.outcome, "started")));
}

/** Best effort, not awaited by callers: telemetry for reads/lookups, plus denied and rate-limited calls. */
export function auditRecord(ctx: McpContext, tool: string, permissions: Permission[], r: AuditResult): void {
  void db
    .insert(mcpAuditLog)
    .values({ ...base(ctx, tool, permissions), outcome: r.outcome, errorCode: r.errorCode, targetIds: r.targetIds, durationMs: r.durationMs })
    .catch((err) => logger.warn({ err, tool, requestId: ctx.requestId }, "mcp audit insert failed"));
}

const RETENTION_DAYS = 90;
const BATCH = 5_000;

/** Deletes rows older than 90 days, 5,000 at a time, so one run never holds a long lock. Returns the total deleted. */
export async function pruneAuditLog(now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 86_400_000).toISOString();
  let total = 0;
  for (;;) {
    const res = await db.execute(sql`DELETE FROM mcp_audit_log WHERE id IN (
      SELECT id FROM mcp_audit_log WHERE created_at < ${cutoff}::timestamptz LIMIT ${BATCH})`);
    total += res.count;
    if (res.count < BATCH) return total;
  }
}

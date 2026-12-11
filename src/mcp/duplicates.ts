// Duplicate guard for write tools that create things (spec §7.4): a retried or doubled call returns the record the
// first call made instead of making another. The lock is applied by runTool (ToolDef.serializeKey), not by handlers.
import { and, desc, eq, gt } from "drizzle-orm";
import { db } from "../../db.js";
import { mcpAuditLog } from "../../drizzle/schema.js";
import type { McpContext } from "./registry.js";

const WINDOW_MS = 2 * 60_000;
const tails = new Map<string, Promise<void>>();
const pending = new Map<string, number>(); // callers queued or running per key, so a flood can't pile up unbounded

/** Most callers (running + queued) one key may hold; runTool refuses more as rate_limited. */
export const MAX_KEY_WAITERS = 5;
// ponytail: per-process counter, like the lock; a second instance gets its own ceiling. Move both to Redis/advisory locks together.
export const keyBusy = (key: string): boolean => (pending.get(key) ?? 0) >= MAX_KEY_WAITERS;
/** Number of keys with callers in flight (tests: must return to 0). */
export const pendingKeyCount = (): number => pending.size;

// ponytail: per-process lock; switch to pg_advisory_xact_lock if we run more than one instance.
/** Runs `fn` after every earlier call with the same key has settled. A rejection does not block the next caller. */
export function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  pending.set(key, (pending.get(key) ?? 0) + 1);
  const run = (tails.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.then(() => {}, () => {}); // never rejects, so it can't poison the chain
  tails.set(key, tail);
  void tail.then(() => {
    const n = (pending.get(key) ?? 1) - 1;
    if (n > 0) pending.set(key, n); else pending.delete(key);
    if (tails.get(key) === tail) tails.delete(key); // last waiter out: don't leak the key
  });
  return run;
}

/**
 * This grant's successful calls to `tool` in the last 2 minutes, newest first; the first one whose `matches` returns
 * a record id wins. `at` is when that earlier call started.
 */
export async function findRecentDuplicate(
  ctx: McpContext,
  tool: string,
  matches: (targetIds: Record<string, unknown>) => Promise<number | null>,
): Promise<{ id: number; at: Date } | null> {
  const rows = await db
    .select({ targetIds: mcpAuditLog.targetIds, createdAt: mcpAuditLog.createdAt })
    .from(mcpAuditLog)
    .where(and(
      eq(mcpAuditLog.grantId, ctx.grant.id),
      eq(mcpAuditLog.tool, tool),
      eq(mcpAuditLog.outcome, "ok"),
      gt(mcpAuditLog.createdAt, new Date(Date.now() - WINDOW_MS)),
    ))
    .orderBy(desc(mcpAuditLog.createdAt), desc(mcpAuditLog.id));
  for (const r of rows) {
    if (!r.targetIds || typeof r.targetIds !== "object") continue;
    const id = await matches(r.targetIds as Record<string, unknown>);
    if (id != null) return { id, at: r.createdAt };
  }
  return null;
}

export function agoText(at: Date, now = Date.now()): string {
  const min = Math.floor((now - at.getTime()) / 60_000);
  return min < 1 ? "just now" : min === 1 ? "1 minute ago" : `${min} minutes ago`;
}

/** "Already created 1 minute ago; returned the existing card. Pass allowDuplicate to create another." */
export function dupSummary(verb: "create" | "log", noun: string, at: Date): string {
  const past = verb === "create" ? "created" : "logged";
  return `Already ${past} ${agoText(at)}; returned the existing ${noun}. Pass allowDuplicate to ${verb} another.`;
}

/** null and undefined are the same "no value" when comparing a stored row to tool input. */
export const nullEq = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

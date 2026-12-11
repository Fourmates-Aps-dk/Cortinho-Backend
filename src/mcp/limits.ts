// Per-call MCP limits (spec §7.7): per connection and per user rate, then per-user and global concurrency.
import { consumeLimit, limitsEnforced } from "../middleware/rateLimit.js";
import type { McpContext } from "./registry.js";

const CONN_PER_MIN = 60;
const USER_PER_MIN = 120;
const USER_CONCURRENT = 4;
const GLOBAL_CONCURRENT = 8; // below the DB pool (postgres-js default max 10), so tool calls can't starve REST of connections
const MINUTE = 60_000;

// ponytail: in-process concurrency counters; Render runs one instance. Move to Redis INCR/DECR with TTL if we scale out.
const perUser = new Map<number, number>();
let inFlight = 0;

export type CallLimit = { ok: true; release(): void } | { ok: false; retryAfterSec: number };

const noop: CallLimit = { ok: true, release() {} };

export async function checkCallLimits(ctx: McpContext): Promise<CallLimit> {
  if (!limitsEnforced()) return noop;

  const conn = await consumeLimit("mcpConn", `${ctx.dbUserId}:${ctx.grant.clientId}`, CONN_PER_MIN, MINUTE, { enforceInTest: true });
  if (!conn.ok) return { ok: false, retryAfterSec: conn.retryAfterSec };
  const user = await consumeLimit("mcpUser", String(ctx.dbUserId), USER_PER_MIN, MINUTE, { enforceInTest: true });
  if (!user.ok) return { ok: false, retryAfterSec: user.retryAfterSec };

  // Both checks and both increments happen in one synchronous step, so a refused call never holds a slot.
  const mine = perUser.get(ctx.dbUserId) ?? 0;
  if (mine >= USER_CONCURRENT || inFlight >= GLOBAL_CONCURRENT) return { ok: false, retryAfterSec: 1 };
  perUser.set(ctx.dbUserId, mine + 1);
  inFlight++;

  let released = false;
  return {
    ok: true,
    release() {
      if (released) return; // exactly once, whatever the caller does
      released = true;
      inFlight--;
      const left = (perUser.get(ctx.dbUserId) ?? 1) - 1;
      if (left > 0) perUser.set(ctx.dbUserId, left);
      else perUser.delete(ctx.dbUserId);
    },
  };
}

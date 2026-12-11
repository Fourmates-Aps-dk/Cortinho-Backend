import rateLimit, { ipKeyGenerator, MemoryStore, type Options, type Store } from "express-rate-limit";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import { redis, KEY_PREFIX } from "../cache/redis.js";
import { env } from "../config/env.js";
import { ErrorCode } from "../types/api.js";

// Counters live in Redis when configured, so limits hold across instances and restarts.
// One store per name: the express limiter and consumeLimit() (MCP) use the same instance, so they share a counter
// in Redis (prefix rl:<name>:) and in the in-process fallback alike.
const stores = new Map<string, Store>();
const storeFor = (name: string): Store => {
  let s = stores.get(name);
  if (!s) {
    s = redis
      ? new RedisStore({ prefix: `${KEY_PREFIX}rl:${name}:`, sendCommand: (cmd: string, ...args: string[]) => redis!.call(cmd, ...args) as Promise<RedisReply> })
      : new MemoryStore();
    stores.set(name, s);
  }
  return s;
};
// Names whose store has been init()ed. express-rate-limit inits the store it is given, so limit() marks the name;
// consumeLimit() then only inits stores nobody else did.
const initialised = new Set<string>();
const limit = (name: string, opts: Partial<Options>) => {
  const mw = rateLimit({ ...opts, store: storeFor(name) });
  initialised.add(name);
  return mw;
};

// Tests flip this so MCP limits are enforced even though NODE_ENV=test normally skips them. Reset it after use.
let enforceInTest = false;
export const __setEnforceLimitsInTest = (v: boolean): void => { enforceInTest = v; };
export const limitsEnforced = (): boolean => env.NODE_ENV !== "test" || enforceInTest;

/**
 * Counts one hit for `key` against the named limiter without Express (MCP tool calls). For a name that also has a web
 * limiter ("api", "ai", "psa", "cgc") this is the same counter, so MCP cannot exceed what the web allows.
 * The window is fixed by whoever created the store first, so pass the same windowMs the web limiter uses.
 */
export async function consumeLimit(
  name: string, key: string, max: number, windowMs: number, opts: { enforceInTest?: boolean } = {},
): Promise<{ ok: boolean; retryAfterSec: number }> {
  if (env.NODE_ENV === "test" && !opts.enforceInTest && !enforceInTest) return { ok: true, retryAfterSec: 0 };
  const store = storeFor(name);
  if (!initialised.has(name)) {
    initialised.add(name);
    store.init?.({ windowMs } as Options); // only for names with no web limiter (limit() inits its own)
  }
  const { totalHits, resetTime } = await store.increment(key);
  if (totalHits <= max) return { ok: true, retryAfterSec: 0 };
  return { ok: false, retryAfterSec: Math.max(1, Math.ceil(((resetTime?.getTime() ?? Date.now() + windowMs) - Date.now()) / 1000)) };
}

// ── Shared error formatter ────────────────────────────────────
const handler = (req: any, res: any) => {
  res.status(429).json({
    ok:        false,
    error: {
      code:    ErrorCode.RATE_LIMITED,
      message: "Too many requests. Please slow down.",
    },
    requestId: req.requestId,
    ts:        new Date().toISOString(),
  });
};

// ── General API limiter ───────────────────────────────────────
// 120 req / 1 min per IP — enough for normal browsing
export const apiLimiter = limit("api", {
  windowMs:         env.RATE_LIMIT_WINDOW_MS,
  max:              env.RATE_LIMIT_MAX,
  standardHeaders:  "draft-7",
  legacyHeaders:    false,
  keyGenerator:     (req) => req.userId || ipKeyGenerator(req.ip || '0.0.0.0'),
  handler,
  skip:             (req) => env.NODE_ENV === "test",
});

// ── AI scan limiter ───────────────────────────────────────────
// Each scan calls Gemini — expensive. 10 req / 1 min per user.
export const aiLimiter = limit("ai", {
  windowMs:         env.RATE_LIMIT_WINDOW_MS,
  max:              env.AI_RATE_LIMIT_MAX,
  standardHeaders:  "draft-7",
  legacyHeaders:    false,
  keyGenerator:     (req) => req.userId || ipKeyGenerator(req.ip || '0.0.0.0'),
  handler,
  skip:             (req) => env.NODE_ENV === "test",
});

// ── Auth limiter ──────────────────────────────────────────────
// Stricter limit on auth endpoints to slow brute-force attempts
export const authLimiter = limit("auth", {
  windowMs:         15 * 60 * 1000,   // 15 minutes
  max:              20,
  standardHeaders:  "draft-7",
  legacyHeaders:    false,
  keyGenerator:     (req) => ipKeyGenerator(req.ip || '0.0.0.0'),
  handler,
});

// ── PSA lookup limiter ────────────────────────────────────────
// PSA's free tier allows 100 calls/day. Cache hits don't reach PSA, but
// cap uncached bursts anyway. 10 req / 1 min per user.
export const psaLimiter = limit("psa", {
  windowMs:         env.RATE_LIMIT_WINDOW_MS,
  max:              env.PSA_RATE_LIMIT_MAX,
  standardHeaders:  "draft-7",
  legacyHeaders:    false,
  keyGenerator:     (req) => req.userId || ipKeyGenerator(req.ip || '0.0.0.0'),
  handler,
  skip:             (req) => env.NODE_ENV === "test",
});

// ── CGC lookup limiter ────────────────────────────────────────
// CGC goes through parse.bot, which bills per call. Cache hits don't reach it,
// but cap uncached bursts anyway. 10 req / 1 min per user.
export const cgcLimiter = limit("cgc", {
  windowMs:         env.RATE_LIMIT_WINDOW_MS,
  max:              env.CGC_RATE_LIMIT_MAX,
  standardHeaders:  "draft-7",
  legacyHeaders:    false,
  keyGenerator:     (req) => req.userId || ipKeyGenerator(req.ip || '0.0.0.0'),
  handler,
  skip:             (req) => env.NODE_ENV === "test",
});

// ── Public comps limiter ──────────────────────────────────────
// Anonymous price search spends our eBay quota. Cache hits are free; 10 req / 1 min per IP.
export const compsLimiter = limit("comps", {
  windowMs:         env.RATE_LIMIT_WINDOW_MS,
  max:              10,
  standardHeaders:  "draft-7",
  legacyHeaders:    false,
  keyGenerator:     (req) => ipKeyGenerator(req.ip || '0.0.0.0'),
  handler,
  skip:             (req) => env.NODE_ENV === "test",
});

// ── Public comps daily cap ────────────────────────────────────
// One shared counter for all anonymous visitors so /public/comps can't drain the eBay quota.
export const compsDailyLimiter = limit("compsDaily", {
  windowMs:         24 * 60 * 60 * 1000,
  max:              env.COMPS_DAILY_MAX,
  standardHeaders:  false,
  legacyHeaders:    false,
  keyGenerator:     () => "global",
  handler: (req: any, res: any) => res.status(429).json({
    ok: false,
    error: { code: ErrorCode.RATE_LIMITED, message: "The free price check is busy today. Sign in to keep checking prices." },
    requestId: req.requestId,
    ts: new Date().toISOString(),
  }),
  skip:             () => env.NODE_ENV === "test",
});

// ── MCP pre-auth limiters ─────────────────────────────────────
// Per IP, before token verification: every bad token can force a JWKS refetch and the authorization-server metadata
// route proxies Clerk. Same ceiling as the general API limiter.
const preauth = (name: string, opts: Partial<Options> = {}) => limit(name, {
  windowMs:         env.RATE_LIMIT_WINDOW_MS,
  max:              () => env.RATE_LIMIT_MAX,
  standardHeaders:  "draft-7",
  legacyHeaders:    false,
  keyGenerator:     (req) => ipKeyGenerator(req.ip || '0.0.0.0'),
  handler,
  skip:             () => !limitsEnforced(),
  ...opts,
});
// /mcp counts only authentication failures (400/401): hosted clients such as Claude.ai share egress IPs across many
// users, so another user's 403 (blocked grant, not on the allowlist) or a tool-level outcome must not lock them out.
// Authenticated traffic is governed by the per-connection/user limits.
export const mcpPreauthLimiter = preauth("mcpPreauth", {
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req, res) => res.statusCode !== 401 && res.statusCode !== 400,
});
// Discovery routes are only hit when a client connects, so a plain per-IP count is fine.
export const mcpDiscoveryLimiter = preauth("mcpDiscovery");

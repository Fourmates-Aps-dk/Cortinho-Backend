// Central tool registry (spec §7.3/§7.4). Every tool call goes through runTool, which enforces, in order:
// permissions -> limits -> durable write audit -> argument validation -> timeout -> error mapping -> audit.
// No handler checks permissions itself.
//
// Tool modules (tools/*.ts) import defineTool/ok/toolError from here and allTools() will import their arrays back:
// an ESM cycle. It is safe because tool modules only call function declarations (hoisted) at load time and
// allTools() reads the arrays at call time. Keep defineTool free of module-level state.
import * as Sentry from "@sentry/node";
import { z } from "zod";
import { env } from "../config/env.js";
import { logger } from "../logger/index.js";
import type { Actor } from "../services/cardEventService.js";
import { auditFinish, auditRecord, auditStart, type AuditResult } from "./audit.js";
import { keyBusy, withKeyLock } from "./duplicates.js";
import { checkCallLimits } from "./limits.js";
import { missingPermissions, type Grant } from "./grants.js";
import type { Permission } from "./types.js";
import { cardTools } from "./tools/cards.js";
import { lookupTools } from "./tools/lookups.js";
import { notificationTools } from "./tools/notifications.js";
import { profileTools } from "./tools/profile.js";
import { sealedTools } from "./tools/sealed.js";
import { timelineTools } from "./tools/timeline.js";
import { statsTools } from "./tools/stats.js";
import { transactionTools } from "./tools/transactions.js";

export interface McpContext {
  dbUserId: number;
  clerkUserId: string;
  grant: Grant;
  currency: string;
  requestId: string;
  signal: AbortSignal;
}

export interface ToolPolicy {
  permissions: Permission[];
  destructive: boolean;
  /** Repeating the same call changes nothing more (MCP idempotentHint). Read tools are always idempotent; default false for writes. */
  idempotent?: boolean;
  /** Talks to external services (MCP openWorldHint). Default false. */
  openWorld?: boolean;
}

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export interface ToolDef {
  name: string;
  description: string;
  input: z.ZodObject<any>;
  policy: ToolPolicy;
  /** Calls with the same key run one at a time (see runTool). For tools with a duplicate guard. */
  serializeKey?: (ctx: McpContext) => string;
  run(ctx: McpContext, args: any): Promise<ToolResult>;
}

export function defineTool<S extends z.ZodObject<any>>(def: {
  name: string;
  description: string;
  input: S;
  policy: ToolPolicy;
  serializeKey?: (ctx: McpContext) => string;
  run(ctx: McpContext, args: z.infer<S>): Promise<ToolResult>;
}): ToolDef {
  return def;
}

/** Write-level tools (write or delete) get the durable started/finished audit; the rest are best effort. */
export const isWriteLevel = (p: ToolPolicy) => p.permissions.some((x) => x === "write" || x === "delete");

/**
 * Summary plus the JSON as text (MCP spec SHOULD, for clients that ignore structuredContent).
 * Handlers may put `targetIds` in `data`; it never reaches the text, and runTool moves it from structuredContent
 * into the audit row.
 */
export function ok(data: Record<string, unknown>, summary: string): ToolResult {
  const { targetIds: _audit, ...visible } = data;
  return {
    content: [{ type: "text", text: summary }, { type: "text", text: JSON.stringify(visible) }],
    structuredContent: data,
  };
}

export function toolError(message: string, code: string): ToolResult {
  return { content: [{ type: "text", text: message }], structuredContent: { error: { code, message } }, isError: true };
}

export function money(v: string | number | null | undefined): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Row -> tool output: drops internal columns (userId, deletedAt) and turns the listed money columns (numeric
 * strings from Postgres) into numbers. Only keys present on the row are touched.
 */
export function toOutput<T extends Record<string, any>>(row: T, moneyKeys: readonly string[] = []): Record<string, any> {
  const { userId: _u, deletedAt: _d, ...r } = row;
  const rest: Record<string, any> = r;
  for (const k of moneyKeys) if (k in rest) rest[k] = money(rest[k]);
  return rest;
}

/** Who card events are attributed to when a tool writes. */
export const mcpActor = (ctx: McpContext): Actor => ({
  source: "mcp",
  clientName: ctx.grant.clientVerifiedDomain ?? ctx.grant.clientName, // verified domain first: the name is self-reported
});

/** Prices are stored in USD; the backend never converts, it just tells the model the user's display currency. */
export function currencyOf(ctx: McpContext): { stored: "USD"; display: string } {
  return { stored: "USD", display: ctx.currency };
}

// ── Test hooks (NODE_ENV=test only) ─────────────────────────
let testTools: ToolDef[] = [];
let timeoutMs = 30_000;
function testOnly(): void {
  if (env.NODE_ENV !== "test") throw new Error("MCP test hooks are only available when NODE_ENV=test");
}
export function __testTools(tools: ToolDef[]): void {
  testOnly();
  testTools = tools;
}
export function __testTimeoutMs(ms: number): void {
  testOnly();
  timeoutMs = ms;
}

/** Every registered tool. Later tasks add each tools/*.ts array here. */
export function allTools(): ToolDef[] {
  return [...cardTools, ...sealedTools, ...transactionTools, ...statsTools, ...profileTools, ...notificationTools, ...timelineTools, ...lookupTools, ...testTools];
}

export function findTool(name: string): ToolDef {
  const t = allTools().find((x) => x.name === name);
  if (!t) throw new Error(`Unknown MCP tool: ${name}`);
  return t;
}

const label = (p: Permission) => p[0].toUpperCase() + p.slice(1);
const errorCodeOf = (r: ToolResult) => (r.structuredContent?.error as { code?: string } | undefined)?.code;

export async function runTool(tool: ToolDef, ctx: McpContext, rawArgs: unknown): Promise<ToolResult> {
  const { permissions } = tool.policy;
  const t0 = Date.now();
  const elapsed = () => Date.now() - t0;

  const missing = missingPermissions(ctx.grant, permissions);
  if (missing.length) {
    auditRecord(ctx, tool.name, permissions, { outcome: "denied", errorCode: "permission_denied", durationMs: elapsed() });
    return toolError(
      `Turn on '${missing.map(label).join("' and '")}' for this app in Cortinho → Settings → Connected apps.`,
      "permission_denied",
    );
  }

  // The lock covers limits -> audit -> handler -> audit finish, so a call's `ok` audit row (with its targetIds) is
  // committed before the next identical call looks for duplicates.
  if (!tool.serializeKey) return execute(tool, ctx, rawArgs);
  const key = tool.serializeKey(ctx);
  // Limits are only checked once a call is dequeued, so cap the queue here or a parallel flood sits in memory.
  if (keyBusy(key)) {
    auditRecord(ctx, tool.name, permissions, { outcome: "rate_limited", errorCode: "rate_limited", durationMs: elapsed() });
    return toolError("Too many requests from this app. Try again in a few seconds.", "rate_limited");
  }
  return withKeyLock(key, () => execute(tool, ctx, rawArgs));
}

async function execute(tool: ToolDef, ctx: McpContext, rawArgs: unknown): Promise<ToolResult> {
  const { permissions } = tool.policy;
  const t0 = Date.now(); // after any queueing on serializeKey, so durationMs is the call itself
  const elapsed = () => Date.now() - t0;

  // Everything from here runs inside one try, so nothing (a limiter outage, a throwing refine/transform) escapes
  // with its raw message, and once auditStart succeeded auditFinish always runs.
  let auditId: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let release: (() => void) | undefined;
  let result: ToolResult;
  let audit: AuditResult;
  try {
    const limit = await checkCallLimits(ctx);
    if (!limit.ok) {
      auditRecord(ctx, tool.name, permissions, { outcome: "rate_limited", errorCode: "rate_limited", durationMs: elapsed() });
      return toolError(`Too many requests from this app. Try again in ${limit.retryAfterSec}s.`, "rate_limited");
    }
    release = limit.release;

    if (isWriteLevel(tool.policy)) {
      try {
        auditId = await auditStart(ctx, tool.name, permissions);
      } catch (err) {
        // No durable record, no write.
        logger.error({ err, tool: tool.name, requestId: ctx.requestId }, "mcp audit start failed");
        Sentry.captureException(err);
        return toolError("Something went wrong.", "internal");
      }
    }

    const parsed = tool.input.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      result = toolError(`Invalid arguments: ${z.prettifyError(parsed.error)}`, "invalid_args");
      audit = { outcome: "tool_error", errorCode: "invalid_args", durationMs: elapsed() };
    } else {
      const ac = new AbortController();
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => { ac.abort(); resolve("timeout"); }, timeoutMs);
      });
      // ponytail: on timeout the handler is only signalled, not killed; it may still finish in the background
      // (its write lands, its audit row says error/timeout). Fine while handlers are short DB calls.
      const r = await Promise.race([tool.run({ ...ctx, signal: AbortSignal.any([ctx.signal, ac.signal]) }, parsed.data), timedOut]);
      if (r === "timeout") {
        logger.warn({ tool: tool.name, requestId: ctx.requestId, timeoutMs }, "mcp tool timed out");
        result = toolError("This took too long and was stopped. It may still have gone through, so check before retrying.", "timeout");
        audit = { outcome: "error", errorCode: "timeout", durationMs: elapsed() };
      } else {
        const { targetIds, ...visible } = r.structuredContent ?? {};
        result = r.structuredContent ? { ...r, structuredContent: visible } : r;
        audit = {
          outcome: r.isError ? "tool_error" : "ok",
          errorCode: r.isError ? errorCodeOf(r) : undefined,
          targetIds: targetIds as AuditResult["targetIds"],
          durationMs: elapsed(),
        };
      }
    }
  } catch (err) {
    result = toolError("Something went wrong.", "internal");
    if (ctx.signal.aborted) {
      // The client went away or cancelled; the failure is most likely the abort itself, not a bug.
      logger.warn({ err, tool: tool.name, requestId: ctx.requestId }, "mcp tool failed after the client cancelled");
      audit = { outcome: "error", errorCode: "cancelled", durationMs: elapsed() };
    } else {
      logger.error({ err, tool: tool.name, requestId: ctx.requestId }, "mcp tool failed");
      Sentry.captureException(err); // no-op unless instrument.ts initialised Sentry
      audit = { outcome: "error", errorCode: "internal", durationMs: elapsed() };
    }
  } finally {
    clearTimeout(timer);
    release?.();
  }

  if (auditId === undefined) {
    auditRecord(ctx, tool.name, permissions, audit);
  } else {
    // The call already happened; a failed update leaves the `started` row, which still records the attempt.
    await auditFinish(auditId, audit).catch((err) => {
      logger.error({ err, tool: tool.name, requestId: ctx.requestId }, "mcp audit finish failed");
      Sentry.captureException(err);
    });
  }
  return result;
}

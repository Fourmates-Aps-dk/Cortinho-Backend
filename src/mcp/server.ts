// MCP protocol layer: one stateless McpServer + transport per HTTP request (spec §7.1).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db.js";
import { users } from "../../drizzle/schema.js";
import * as Sentry from "@sentry/node";
import { logger } from "../logger/index.js";
import { resolveGrant } from "./grants.js";
import type { McpHandler } from "./http.js";
import { allTools, isWriteLevel, runTool, toolError, type McpContext } from "./registry.js";

/**
 * tools/list and tools/call are set on the underlying Server instead of via registerTool: registerTool makes the SDK
 * Zod-validate arguments before our callback runs, which would skip the permission check and the audit for bad
 * arguments. runTool owns validation, so the order (permissions first, every call audited) holds.
 */
export function buildMcpServer(ctx: McpContext): McpServer {
  const mcp = new McpServer({ name: "cortinho", version: "1.0.0" }, { capabilities: { tools: {} } });
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: allTools().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: z.toJSONSchema(t.input, { target: "draft-7", io: "input" }) as { type: "object" },
      annotations: {
        readOnlyHint: !isWriteLevel(t.policy),
        destructiveHint: t.policy.destructive,
        idempotentHint: t.policy.idempotent ?? !isWriteLevel(t.policy),
        openWorldHint: t.policy.openWorld ?? false,
      },
    })),
  }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    // Task-augmented calls never get here: no tasks capability is advertised, so the SDK's Server refuses them.
    const tool = allTools().find((t) => t.name === req.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${req.params.name} not found`);
    try {
      // extra.signal: this request cancelled by the client (notifications/cancelled); ctx.signal: connection closed.
      return await runTool(tool, { ...ctx, signal: AbortSignal.any([ctx.signal, extra.signal]) }, req.params.arguments ?? {});
    } catch (err) {
      // Backstop: the SDK would otherwise send the raw error message to the client.
      logger.error({ err, tool: tool.name, requestId: ctx.requestId }, "mcp runTool threw");
      Sentry.captureException(err);
      return toolError("Something went wrong.", "internal");
    }
  });
  return mcp;
}

export const handleMcp: McpHandler = async (req, res, token, dbUserId) => {
  // Stateless: nothing to push, so no standalone GET SSE stream (it would hold a connection open) and no session to DELETE.
  if (req.method !== "POST") {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
    return;
  }
  // Listen before any await, so a client that leaves early is still noticed. Also fires after a normal response.
  const ac = new AbortController();
  res.on("close", () => ac.abort());

  // A disconnected grant throws McpAuthError("blocked") -> 403; a pre-revoke token throws "revoked" -> 401 challenge (see mcpRouter).
  const grant = await resolveGrant(dbUserId, token);
  const [user] = await db.select({ currency: users.currency }).from(users).where(eq(users.id, dbUserId));
  if (ac.signal.aborted) return; // client already gone

  const server = buildMcpServer({
    dbUserId,
    clerkUserId: token.clerkUserId,
    grant,
    currency: user?.currency ?? "USD",
    requestId: req.requestId,
    signal: ac.signal,
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  ac.signal.addEventListener("abort", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
};

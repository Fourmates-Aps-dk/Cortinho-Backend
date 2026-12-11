// MCP protocol layer: one stateless McpServer + transport per HTTP request (spec §7.1).
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db.js";
import { users } from "../../drizzle/schema.js";
import { resolveGrant } from "./grants.js";
import type { McpHandler } from "./http.js";
import { allTools, runTool, type McpContext } from "./registry.js";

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
        readOnlyHint: !t.policy.permissions.some((p) => p === "write" || p === "delete"),
        destructiveHint: t.policy.destructive,
      },
    })),
  }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = allTools().find((t) => t.name === req.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${req.params.name} not found`);
    return runTool(tool, ctx, req.params.arguments ?? {});
  });
  return mcp;
}

export const handleMcp: McpHandler = async (req, res, token, dbUserId) => {
  // Stateless: nothing to push, so no standalone GET SSE stream (it would hold a connection open) and no session to DELETE.
  if (req.method !== "POST") {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
    return;
  }
  // A revoked grant throws McpAuthError; mcpRouter answers it with the 401 challenge, like a bad token.
  const grant = await resolveGrant(dbUserId, token);
  const [user] = await db.select({ currency: users.currency }).from(users).where(eq(users.id, dbUserId));

  const ac = new AbortController();
  const server = buildMcpServer({
    dbUserId,
    clerkUserId: token.clerkUserId,
    grant,
    currency: user?.currency ?? "USD",
    requestId: req.requestId,
    signal: ac.signal,
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    ac.abort(); // client went away: tell running tools
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
};

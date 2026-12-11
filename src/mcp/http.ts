// HTTP shell for /mcp: kill switch, Origin check, CORS, token verification, user allowlist, discovery routes.
// The MCP protocol itself is plugged in as `handle`. Mounted in app.ts BEFORE the global CORS/helmet/json middleware,
// because the global CORS answers every OPTIONS preflight itself and allows credentials, which /mcp must not.
import express, { Router, type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import {
  authorizationServerMetadataHandler,
  protectedResourceMetadataHandler,
} from "@clerk/mcp-tools/express";
import { env } from "../config/env.js";
import { logger } from "../logger/index.js";
import { mcpDiscoveryLimiter, mcpPreauthLimiter } from "../middleware/rateLimit.js";
import { resolveDbUser } from "../services/userService.js";
import { ErrorCode } from "../types/api.js";
import { sendError } from "../utils/response.js";
import { McpAuthError, type McpTokenVerifier, type VerifiedToken } from "./types.js";

export type McpHandler = (req: Request, res: Response, token: VerifiedToken, dbUserId: number) => Promise<void>;

const csv = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean);

function resourceMetadataUrl(): string {
  return `${new URL(env.MCP_RESOURCE_URL!).origin}/.well-known/oauth-protected-resource/mcp`;
}

// Everything below reads `env` per request, so the kill switch and allowlists take effect without a rebuild of the app.
function killSwitch(_req: Request, _res: Response, next: NextFunction) {
  next(env.MCP_ENABLED ? undefined : "router"); // falls through to the app's 404
}

function originCheck(req: Request, res: Response, next: NextFunction) {
  const origin = req.headers.origin;
  if (origin === undefined) return next();
  if (!csv(env.MCP_ALLOWED_ORIGINS).includes(origin)) {
    return sendError(res, 403, ErrorCode.FORBIDDEN, "Origin not allowed", req.requestId);
  }
  // This origin only, never `*`, never credentials: the bearer token is the only credential.
  res.vary("Origin");
  res.set({
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    "Access-Control-Max-Age": "600",
  });
  next();
}

export function mcpRouter(opts: { verifier: McpTokenVerifier; handle: McpHandler }): Router {
  const router = Router();
  const secure = helmet();

  // Discovery. resourceUrl is passed explicitly so the metadata never depends on Host / X-Forwarded-*.
  // Handlers are built per request because they read the resource URL, and the kill switch, from live env.
  router.all("/.well-known/oauth-protected-resource/mcp", killSwitch, mcpDiscoveryLimiter, (req, res) =>
    protectedResourceMetadataHandler({ resourceUrl: env.MCP_RESOURCE_URL! })(req, res),
  );
  router.all("/.well-known/oauth-authorization-server", killSwitch, mcpDiscoveryLimiter, (req, res, next) =>
    authorizationServerMetadataHandler()(req, res).catch(next),
  );

  router.all(
    "/mcp",
    killSwitch,
    secure,
    originCheck,
    mcpPreauthLimiter,
    (req, res, next) => (req.method === "OPTIONS" ? void res.sendStatus(204) : next()),
    express.json({ limit: "256kb" }),
    async (req, res) => {
      // RFC 6750: error="invalid_token" only when a token was presented; a missing token gets the bare challenge.
      const challenge = (invalidToken: boolean) => {
        res.set("WWW-Authenticate", `Bearer resource_metadata="${resourceMetadataUrl()}"${invalidToken ? ', error="invalid_token"' : ""}`);
        sendError(res, 401, ErrorCode.UNAUTHORIZED, "Invalid or missing access token", req.requestId);
      };
      let token: VerifiedToken;
      try {
        token = await opts.verifier(req.headers.authorization);
      } catch (err) {
        if (err instanceof McpAuthError) return challenge(err.reason !== "missing");
        // Verifier couldn't decide (Clerk/JWKS down): the caller's token may be fine, so no 401 challenge.
        logger.error({ err, requestId: req.requestId }, "MCP token verification unavailable");
        return sendError(res, 503, ErrorCode.INTERNAL, "Authentication is temporarily unavailable", req.requestId);
      }

      const dbUserId = await resolveDbUser(token.clerkUserId);
      if (env.MCP_ALLOWED_USERS && !csv(env.MCP_ALLOWED_USERS).includes(String(dbUserId))) {
        res.status(403).json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Cortinho's AI connection isn't available for your account yet." },
          id: null,
        });
        return;
      }

      try {
        await opts.handle(req, res, token, dbUserId);
      } catch (err) {
        if (err instanceof McpAuthError && !res.headersSent) {
          // Grant disconnected in Cortinho ("blocked"): 403 and no challenge, so the client doesn't loop on re-authentication.
          // A token issued before the grant's last revoke ("revoked", grant active again): 401 challenge, so the client signs in again.
          if (err.reason === "blocked") {
            res.status(403).json({ jsonrpc: "2.0", error: { code: -32001, message: err.message }, id: null });
            return;
          }
          return challenge(true);
        }
        throw err;
      }
    },
  );

  return router;
}

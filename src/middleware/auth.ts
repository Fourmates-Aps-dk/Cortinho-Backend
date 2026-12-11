// Dual-mode auth middleware:
//   Web  → Bearer token from Clerk (useAuth().getToken())
//   iOS  → same Bearer token, no cookie required
//
// After verification, resolves the internal DB user ID so handlers never
// touch clerk_id directly — they use req.dbUserId for all DB queries.

import { Request, Response, NextFunction } from "express";
import jwt, { JwtPayload } from "jsonwebtoken";
import crypto from "crypto";
import { CacheKey, cached } from "../cache/index.js";
import { db } from "../../db.js";
import { users } from "../../drizzle/schema.js";
import { eq } from "drizzle-orm";
import { env } from "../config/env.js";
import { logger } from "../logger/index.js";
import { resolveDbUser } from "../services/userService.js";
import { sendError } from "../utils/response.js";
import { ErrorCode } from "../types/api.js";

interface ClerkJwks { keys: ClerkJwk[] }
interface ClerkJwk  { kid: string; kty: string; [k: string]: unknown }
interface ClerkPayload extends JwtPayload { sub: string }

async function fetchJwks(): Promise<ClerkJwks> {
  const url = `https://${env.CLERK_INSTANCE}/.well-known/jwks.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  return res.json() as Promise<ClerkJwks>;
}

function jwkToPem(jwk: ClerkJwk): string {
  const key = crypto.createPublicKey({ key: jwk as any, format: "jwk" });
  return key.export({ format: "pem", type: "spki" }).toString();
}

/**
 * Clerk OAuth access tokens (MCP clients) use the same keys and issuer as session tokens, so they must be refused
 * here: they are audience-bound to /mcp and carry a grant, neither of which REST enforces.
 */
export function isOAuthAccessToken(header: { typ?: unknown }, payload: unknown): boolean {
  const typ = typeof header.typ === "string" ? header.typ.toLowerCase() : "";
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  return typ === "at+jwt" || typ === "application/at+jwt" || "client_id" in p;
}

export async function verifyClerkJwt(token: string): Promise<string> {
  const jwks = await cached<ClerkJwks>(CacheKey.jwks(), 3600, fetchJwks);
  const decoded = jwt.decode(token, { complete: true });
  if (!decoded) throw new Error("Malformed JWT");

  const kid = (decoded.header as any).kid as string;
  const jwk = jwks.keys.find((k) => k.kid === kid);
  if (!jwk) throw new Error("No matching JWK for kid");

  const pem = jwkToPem(jwk);
  const payload = jwt.verify(token, pem, {
    algorithms: ["RS256"],
    issuer:     `https://${env.CLERK_INSTANCE}`,
  }) as ClerkPayload;
  if (isOAuthAccessToken(decoded.header, payload)) throw new Error("OAuth access token is not a session token");

  return payload.sub;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return sendError(res, 401, ErrorCode.UNAUTHORIZED, "Missing Bearer token", req.requestId);
  }

  const token = authHeader.slice(7);
  try {
    const clerkId = await verifyClerkJwt(token);
    const dbUserId = await resolveDbUser(clerkId);
    req.userId   = clerkId;
    req.dbUserId = dbUserId;
    next();
  } catch (err) {
    logger.warn({ err, requestId: req.requestId }, "Auth failed");
    return sendError(res, 401, ErrorCode.UNAUTHORIZED, "Invalid or expired token", req.requestId);
  }
}

// Admin-only guard — always chained after requireAuth
export async function requireAdmin(req: Request, res: Response, next: NextFunction) {
  const user = await db.query.users.findFirst({
    where: eq(users.id, req.dbUserId!),
    columns: { role: true },
  });
  if (user?.role !== "admin") {
    return sendError(res, 403, ErrorCode.FORBIDDEN, "Admin access required", req.requestId);
  }
  next();
}

// Verifies Clerk OAuth access tokens for /mcp. Only `oauth_token` with aud = MCP_RESOURCE_URL is accepted;
// Clerk checks signature (instance JWKS, RS256), exp/nbf, token type (at+jwt) and audience (aud must contain the
// resource URL; a token with no `aud` is rejected); we then require aud to EQUAL the resource URL. `iss` is not compared; issuer is bound only via the JWKS key.
import { createClerkClient } from "@clerk/backend";
import { decodeJwt } from "@clerk/backend/jwt";
import { env } from "../config/env.js";
import { McpAuthError, type ClientInfo, type McpTokenVerifier } from "./types.js";

let client: ReturnType<typeof createClerkClient> | undefined;
function clerk() {
  if (!env.MCP_RESOURCE_URL || !env.CLERK_SECRET_KEY || !env.CLERK_PUBLISHABLE_KEY) {
    throw new Error("MCP auth needs MCP_RESOURCE_URL, CLERK_SECRET_KEY and CLERK_PUBLISHABLE_KEY");
  }
  return (client ??= createClerkClient({ secretKey: env.CLERK_SECRET_KEY, publishableKey: env.CLERK_PUBLISHABLE_KEY }));
}

/** RFC 6750: the scheme is case-insensitive. Returns the token, or null for a missing or non-Bearer header. */
export function bearerToken(authorization: string | undefined): string | null {
  return /^bearer[ \t]+(\S+)$/i.exec(authorization?.trim() ?? "")?.[1] ?? null;
}

/** `aud` must be exactly the resource URL (Clerk only checks that it contains it): a string, or an array of just it. */
export function audienceIs(aud: unknown, expected: string): boolean {
  return aud === expected || (Array.isArray(aud) && aud.length === 1 && aud[0] === expected);
}

// Clerk reports every OAuth-JWT failure as reason "token-verification-failed" and keeps the cause only in the
// message, so a key-set load failure or network error can only be told apart from a bad token by its text.
// A 5xx with an HTML/empty body makes Clerk's `response.json()` throw a SyntaxError, so those strings count too (Clerk's
// decodeJwt catches its own JSON.parse errors, so a malformed token reports "Invalid JWT form", never these).
// A JWKS "kid mismatch" says "...signing key in JWKS that matches the kid", so match the load failures narrowly.
const OUTAGE =
  /failed to load jwks|error loading clerk jwks|jwks endpoint did not contain|failed to resolve jwk|missing clerk secret key|invalid secret key|fetch failed|econn(refused|reset)|enotfound|etimedout|eai_again|socket hang up|is not valid json|unexpected end of json input/i;
export function isClerkOutage(message: string): boolean {
  return OUTAGE.test(message);
}

export const verifyMcpToken: McpTokenVerifier = async (authorization) => {
  const token = bearerToken(authorization);
  if (!token) throw new McpAuthError("Missing bearer token", "missing");

  // authenticateRequest only reads the headers and (for session tokens) the URL; the URL here is never used.
  const request = new Request(env.MCP_RESOURCE_URL!, { headers: { authorization: `Bearer ${token}` } });
  const state = await clerk().authenticateRequest(request, {
    acceptsToken: "oauth_token",
    audience: env.MCP_RESOURCE_URL,
  });
  if (!state.isAuthenticated) {
    // A Clerk/JWKS outage is not the caller's fault: a plain Error becomes a 503, not a 401 that makes clients re-auth.
    if (isClerkOutage(state.message ?? "")) throw new Error(`Clerk token verification unavailable: ${state.message}`);
    throw new McpAuthError("Invalid token", "invalid");
  }

  const auth = state.toAuth();
  if (auth.tokenType !== "oauth_token" || !auth.userId || !auth.clientId) {
    throw new McpAuthError("Token has no user or client", "invalid");
  }

  // The auth object doesn't expose `iat` or `aud`, so read them from the (already verified) JWT.
  let iat: unknown, aud: unknown;
  try {
    ({ iat, aud } = decodeJwt(token).payload as { iat?: unknown; aud?: unknown });
  } catch { /* opaque token */ }
  if (typeof iat !== "number") throw new McpAuthError("Token is not a JWT with iat", "invalid");
  if (!audienceIs(aud, env.MCP_RESOURCE_URL!)) throw new McpAuthError("Token audience is not this resource", "invalid");

  return { clerkUserId: auth.userId, clientId: auth.clientId, issuedAt: new Date(iat * 1000) };
};

function hostOf(url: string | undefined): string | null {
  try { return url ? new URL(url).hostname : null; } catch { return null; }
}

/** Display info for a consent/connection list. Everything here except verifiedDomain is client-claimed. */
export async function describeClient(clientId: string): Promise<ClientInfo> {
  // CIMD: the client id is an https URL on the client's own domain, so the hostname is proven.
  const verifiedDomain = clientId.startsWith("https://") ? hostOf(clientId) : null;
  let name: string | null = null;
  let redirectDomain: string | null = null;
  try {
    // nameQuery matches an exact client id as well as a name substring
    const { data } = await clerk().oauthApplications.list({ nameQuery: clientId, limit: 5 });
    const app = data.find((a) => a.clientId === clientId);
    name = app?.name ?? null;
    redirectDomain = hostOf(app?.redirectUris[0]);
  } catch {
    // display-only lookup: fall back to nulls
  }
  return { name, verifiedDomain, redirectDomain };
}

// Verifies Clerk OAuth access tokens for /mcp. Only `oauth_token` with aud = MCP_RESOURCE_URL is accepted;
// Clerk checks signature (instance JWKS, RS256), exp/nbf, token type (at+jwt) and audience (aud must contain the
// resource URL; a token with no `aud` is rejected). `iss` is not compared; issuer is bound only via the JWKS key.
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

export const verifyMcpToken: McpTokenVerifier = async (authorization) => {
  if (!authorization?.startsWith("Bearer ")) throw new McpAuthError("Missing bearer token", "missing");

  // authenticateRequest only reads the headers and (for session tokens) the URL; the URL here is never used.
  const request = new Request(env.MCP_RESOURCE_URL!, { headers: { authorization } });
  const state = await clerk().authenticateRequest(request, {
    acceptsToken: "oauth_token",
    audience: env.MCP_RESOURCE_URL,
  });
  if (!state.isAuthenticated) throw new McpAuthError("Invalid token", "invalid");

  const auth = state.toAuth();
  if (auth.tokenType !== "oauth_token" || !auth.userId || !auth.clientId) {
    throw new McpAuthError("Token has no user or client", "invalid");
  }

  // The auth object doesn't expose `iat`, so read it from the (already verified) JWT.
  let iat: unknown;
  try { iat = decodeJwt(authorization.slice("Bearer ".length)).payload.iat; } catch { /* opaque token */ }
  if (typeof iat !== "number") throw new McpAuthError("Token is not a JWT with iat", "invalid");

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

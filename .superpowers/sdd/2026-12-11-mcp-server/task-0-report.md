# Task 0 (part a) report: Clerk OAuth token verification

Status: DONE_WITH_CONCERNS (live check not run, by controller ruling)

## Implemented
- Deps pinned exact: @modelcontextprotocol/sdk 1.32.2, @clerk/mcp-tools 1.0.0, @clerk/backend 3.38.0, @clerk/express 2.1.107
  (the dependencies were NOT actually installed in the worktree; I ran `pnpm add --save-exact`). mcp-tools peers: @clerk/backend ^3.19.0, @clerk/express ^2.1.70, SDK ^1.32.0, express ^5.
  @clerk/backend alone is enough for verifyToken.ts; @clerk/express is only there as the peer of `@clerk/mcp-tools/express` (later tasks).
- `src/config/env.ts` + `.env.example`: MCP_ENABLED, MCP_RESOURCE_URL, MCP_ALLOWED_ORIGINS, MCP_ALLOWED_USERS (regex-validated numeric comma list), CLERK_SECRET_KEY, CLERK_PUBLISHABLE_KEY, plus superRefine requiring RESOURCE_URL + both Clerk keys when MCP_ENABLED. Checked manually: enabled without them fails with 3 issues; default parse gives false / claude.ai,chatgpt.com origins.
- `src/mcp/types.ts`: exactly the brief's interface names/shapes.
- `src/mcp/verifyToken.ts`: `verifyMcpToken`, `describeClient`.
- `scripts/check-mcp-auth.ts`: written, compiles, NOT run. Skipping the wrong-audience token (MCP_TEST_OTHER_AUD_TOKEN unset) counts as FAIL, since that check is the stop-ship one.

## Clerk APIs used (read from installed .d.ts / dist)
- `@clerk/backend`: `createClerkClient({ secretKey, publishableKey })`, then
  `clerk.authenticateRequest(new Request(url, { headers: { authorization } }), { acceptsToken: "oauth_token", audience: env.MCP_RESOURCE_URL })`.
  `AuthenticateRequestOptions` has `acceptsToken` and `audience`. Dist code `verifyOAuthJwt` requires header typ `at+jwt` / `application/at+jwt` (so session JWTs are rejected) and `assertOAuthAudienceClaim` rejects a missing/empty aud and any mismatch. Audience check is therefore possible; no BLOCKED.
- Unauthenticated state -> `McpAuthError("Invalid token","invalid")`; no/non-Bearer header -> `"missing"`.
- Claims mapping (from `IdPOAuthAccessToken.fromJwtPayload`): `sub` -> `auth.userId` -> `clerkUserId`; `client_id` -> `auth.clientId` -> `clientId`; `iat` -> `createdAt` on the resource, but `toAuth()` does NOT expose it, so `issuedAt` comes from `decodeJwt(token).payload.iat * 1000` (`@clerk/backend/jwt`, legacy-return form, throws on non-JWT) after Clerk has already verified the token. An opaque (non-JWT) token is rejected as "invalid" at that step, which matches the spec's JWT-format requirement.
- `@clerk/mcp-tools/express` exposes `mcpAuth` (does the same authenticateRequest call; `verifyToken` option available), `protectedResourceMetadataHandler`, `authorizationServerMetadataHandler`, `streamableHttpHandler`, `toClerkAuthInfo` (`ClerkOAuthAuth` has clientId/userId/scopes; no iat either). These are for later tasks.
- describeClient: Clerk DOES support lookup by client id: `clerk.oauthApplications.list({ nameQuery: clientId, limit: 5 })` ("exact client ID" match per the d.ts); filter `a.clientId === clientId`; `name = app.name`, `redirectDomain = hostname(app.redirectUris[0])`. `verifiedDomain` = hostname when clientId starts with `https://` (CIMD). Lookup errors fall back to nulls. UNVERIFIED live: whether CIMD clients appear in the oauthApplications list at all (if not, name/redirectDomain are null for them, verifiedDomain still set).

## Tests / TDD
- RED: `node --env-file-if-exists=.env --import tsx --test tests/mcpTypes.test.ts` -> `ERR_MODULE_NOT_FOUND ... src/mcp/types.js`, 1 fail.
- GREEN (after types.ts): 3 pass, 0 fail.
- Full: `npx tsc --noEmit` clean; `pnpm test` 16 pass, 0 fail.
- verifyToken.ts has no unit test (needs live Clerk); covered by the script in a later task.

## Files
Created: src/mcp/types.ts, src/mcp/verifyToken.ts, scripts/check-mcp-auth.ts, tests/mcpTypes.test.ts, this report.
Modified: package.json, pnpm-lock.yaml, src/config/env.ts, .env.example.
Not done (per ruling): Steps 6-run, 7, 8 (notes file docs/superpowers/notes/mcp-phase0.md), Clerk config.

## Self-review / concerns
- Key rotation: not testable offline; Clerk's verifier resolves keys via JWKS (`resolveKeyAndVerifyJwt`); confirm the refetch-on-unknown-kid behaviour in the notes task.
- Script tampering variants re-use the original signature, so they fail on signature before reaching the claim check; that proves rejection, not which claim. Acceptable for the acceptance list.
- Clerk network failures during authenticateRequest surface as unauthenticated -> "invalid" (client sees 401). The later middleware may want to distinguish 5xx from bad tokens (mcp-tools does via McpTokenVerificationError).
- `verifyMcpToken` and `describeClient` throw a plain Error if env is not configured (MCP disabled); callers only mount them when MCP_ENABLED.
- MCP_ENABLED accepts only "true"/"false" (anything else fails env parse).

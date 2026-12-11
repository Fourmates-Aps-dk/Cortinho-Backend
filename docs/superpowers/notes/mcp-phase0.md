# MCP phase 0: token verification against real Clerk

Run 2026-12-11 against the Clerk dev instance (`major-chow-86`), backend from the `feat/mcp-server` worktree on
`http://localhost:3002` with `MCP_RESOURCE_URL=http://localhost:3002/mcp`, local Postgres (`cortinho_test`),
client = MCP Inspector 2.18.0 using a temporary pre-registered public OAuth app (Inspector 2.18 has no CIMD support
and DCR is off on the instance). The temporary OAuth app was deleted afterwards.

## Versions pinned

| Package | Version |
|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2 |
| `@clerk/backend` | 3.38.0 |
| `@clerk/express` | 2.1.107 |
| `@clerk/mcp-tools` | 1.0.0 |

SDK 1.32.2 protocol revisions: `2025-11-25` (latest), `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`.
Inspector negotiated `2025-11-25`.

## Clerk instance settings

OAuth: JWT access tokens, "Include audience" on, PKCE required, CIMD published with admission
"Any compatible CIMD client", Dynamic Client Registration off.

## Claims mapping (`src/mcp/verifyToken.ts`)

- `authenticateRequest(req, { acceptsToken: "oauth_token", audience })` checks signature (instance JWKS, RS256),
  `exp`/`nbf`, token type `at+jwt`, and that `aud` contains the resource URL. We additionally require `aud` to
  equal the resource URL.
- `auth.userId` → `clerkUserId` (the `sub` claim); `auth.clientId` → `clientId` (Clerk's `client_id` claim).
- `iat` and `aud` are read from the already-verified JWT payload (`decodeJwt`), because the auth object doesn't expose them.
- Key rotation: Clerk's verifier refetches the JWKS when it sees an unknown `kid`, so a rotated key is picked up on the
  first token signed with it. Not exercised live.
- A JWKS load failure / network error maps to 503 (no auth challenge), every other failure to 401 `invalid_token`.

## describeClient

- CIMD client: `client_id` is an `https://` URL, so its hostname is the verified domain.
- Pre-registered / DCR client: name and first redirect URI's host come from the Clerk Backend API
  (`oauthApplications.list({ nameQuery: clientId })`). Both are client-claimed and shown as such.
- Live: the Inspector app resolved to name "MCP Inspector (local test)", no verified domain (not CIMD).

## Live results

| Check | Result |
|---|---|
| Discovery: `/.well-known/oauth-protected-resource/mcp` returns the resource and the Clerk issuer | PASS |
| `POST /mcp` without a token → 401 with `WWW-Authenticate: Bearer resource_metadata=…` | PASS |
| OAuth sign-in through Clerk, then `initialize` + `tools/list` (14 read tools) | PASS |
| `list_cards` with a real token | PASS (empty list, local DB) |
| First call creates grant with `read, write, lookups` and an `mcp_connected` notification | PASS |
| Audit row written for the tool call | PASS |
| Wrong audience: same token, server restarted with `MCP_RESOURCE_URL=http://localhost:3002/mcp-alt` → 401; restarted with the right URL → same token accepted again | PASS |
| Revoke (grant set to revoked, `tokens_valid_after = now`) → next call with the old token 401 | PASS |
| Reconnect after revoke restores the stored permissions and sends `mcp_reconnected` | PASS (see finding below) |

### Not run live: `scripts/check-mcp-auth.ts`

The script needs the raw access token (and a Clerk session JWT from the web app) in env vars. The browser automation
can't read the token out of Inspector's session storage, and the token was deliberately not copied out by other means.
Its tampered-token cases (wrong issuer, flipped signature, `alg: none`/HS256, expired, future `nbf`, session JWT,
garbage) all fail at Clerk's signature or token-type check. To run it yourself:

```bash
MCP_ENABLED=true MCP_RESOURCE_URL=http://localhost:3002/mcp \
MCP_TEST_TOKEN=<access token from Inspector → Connection Info> \
MCP_TEST_SESSION_JWT=<web app: await window.Clerk.session.getToken()> \
MCP_TEST_OTHER_AUD_TOKEN=<same access token> \
pnpm tsx scripts/check-mcp-auth.ts
```

(With `MCP_TEST_OTHER_AUD_TOKEN` set to the same token, run once more with `MCP_RESOURCE_URL=http://localhost:3002/mcp-alt`:
"wrong audience rejected" must PASS there.)

## Finding: revoke is undone silently by the client

After the revoke, Inspector got a 401, obtained a new token from Clerk without any user interaction, and the next
call reactivated the grant (stored permissions kept, `mcp_reconnected` notification sent). The spec says a token
issued after `revoked_at` comes from "fresh consent", but a client holding a Clerk session or refresh token can get
a new token without showing consent. So "Disconnect" in Connected apps currently signs a client out only until its
next token refresh.

**Decided (user, 2026-12-11): option A.** A revoked grant stays blocked (403, no auth challenge) until the user
chooses "Allow again" in Connected apps; that restores the earlier permissions. Implemented in Task 16; spec §7.3 updated.

## Final checks (Task 18)

Date: 2026-12-11

- Backend `pnpm test`: 33 pass, 0 fail.
- Backend `pnpm test:int`: 159 pass, 0 fail.
- Backend `npx tsc --noEmit`: clean.
- Frontend `pnpm run lint`: 0 errors, 1 warning (existing `<img>` in `components/CardImageZoom.tsx`).
- Frontend `pnpm run build`: succeeded.

End-to-end with real clients: pending (controller)

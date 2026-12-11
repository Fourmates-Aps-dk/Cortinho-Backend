# Cortinho MCP Server Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A remote MCP endpoint at `/mcp` in the Cortinho backend that lets each user connect their own account (Clerk OAuth) and manage their collection through ~40 permission-checked, audited, rate-limited tools, plus a per-card history timeline and a Connected apps settings page.

**Architecture:** Stateless Streamable HTTP route inside the existing Express app. Clerk issues and we verify OAuth access tokens. Our own `mcp_grants` table is the authority for per-connection permissions and revocation. Every tool goes through one registry wrapper (grant → permissions → limits → audit → handler) and calls the existing `src/services/*`. Card changes write `card_events` rows inside the same DB transaction as the change.

**Tech Stack:** Express 5, Drizzle + postgres-js, Zod 4, `@modelcontextprotocol/sdk@1.32.2`, `@clerk/mcp-tools@1.0.0` (+ its `@clerk/express`/`@clerk/backend` peers), node:test via tsx, local Postgres for integration tests. Frontend: Next.js 16 + Holo app CSS.

**Spec:** `docs/superpowers/specs/2026-12-11-mcp-server-design.md` (approved). Read it before any task; section refs below (§x.y) point into it.

## Global Constraints

- Two git repos: `backend/` and `frontend/`. Work on branch `feat/mcp-server` in each (create from `main` in backend; from the current branch `feat-ui` in frontend). Never commit to `main`.
- ESM with `.js` suffixes on relative imports. New env vars go in `src/config/env.ts` (Zod) **and** `.env.example`; read `env`, never `process.env`.
- New tables/constraints: add to `drizzle/schema.ts`, write handwritten idempotent SQL in `drizzle/migrations/` (`IF NOT EXISTS` / `DO $$ … EXCEPTION WHEN duplicate_object …`), add table names to `OWNED_TABLES` in `drizzle.config.ts`. Never run migrations against the Supabase DB from a task; the user applies them.
- Integration tests run only against local Postgres via `.env.test`. The harness must refuse to run if `DATABASE_URL`'s host isn't `localhost` or `127.0.0.1`.
- Identity comes only from the verified token. No tool input schema may contain `userId`, `user_id`, `dbUserId` or `clerkId`.
- Permissions: `read`, `write`, `delete`, `lookups`. Default on a new grant: `["read","write","lookups"]`. Reactivation after revoke restores the stored permissions, never defaults.
- Limits (exact): 60 calls/min per connection; 120 calls/min per user; 4 concurrent calls per user; 20 concurrent calls for the whole endpoint; 30 s tool timeout; bulk ≤ 50 ids; `pageSize` ≤ 100; `/mcp` body ≤ 256 kB; `add_card_log.note` ≤ 2,000 chars; `card_events.changes` ≤ 8 kB; duplicate window 2 minutes; audit retention 90 days, pruned in batches of 5,000.
- No `delete_transaction` tool. Nothing hard-deletes through MCP.
- Money in tool output: numbers in USD (convert numeric strings with `Number()`), plus `currency: { stored: "USD", display: <user.currency> }` on any result containing money.
- Frontend: Holo classes from `components/app/app.css`; no Tailwind colour utilities; backend calls via `lib/api-fetch.ts`.
- Backend checks before every commit: `npx tsc --noEmit` and `pnpm test`. Frontend: `pnpm run lint` and `pnpm run build`.
- Commit messages end with the attribution line given to you by the session.

## Review Focus

1. **Money arrives as strings.** Drizzle returns `numeric` columns as strings (`"12.50"`). Expected: every tool returns numbers. Pinned in Task 7 (`money fields are numbers`).
2. **Soft-deleted ids passed to write tools.** Expected: `not_found`, never a revived or changed card. Pinned in Task 12 (`update on a deleted card is not_found`).
3. **Huge or odd search strings** (10k chars, emoji, `%`/`_`). Expected: validation error over 200 chars; no SQL wildcards leaking matches. Pinned in Task 7 (`search is capped and literal`).
4. **Two identical creates at the same moment** (client retry racing the original). Expected: exactly one record; the second returns `duplicateOf`. Pinned in Task 12 (`parallel duplicate creates make one record`).
5. **First MCP call from a user with no DB row yet** (Clerk webhook hasn't fired). Expected: the user row is created and the call succeeds, as REST does today. Pinned in Task 3 (`unknown clerk user gets a db row`).

---

## File Structure

Backend (`backend/`):

| Path | Responsibility |
|---|---|
| `src/mcp/types.ts` | `Permission`, `VerifiedToken`, `McpTokenVerifier`, `McpContext`, `ToolPolicy`, `ClientInfo` |
| `src/mcp/verifyToken.ts` | Clerk-backed `verifyMcpToken` + `describeClient` (Task 0) |
| `src/mcp/http.ts` | Express router: `/mcp`, discovery routes, Origin check, kill switch, user allowlist |
| `src/mcp/grants.ts` | grant resolve/create/reactivate/revoke/update |
| `src/mcp/audit.ts` | audit start/finish/record + `pruneAuditLog` |
| `src/mcp/limits.ts` | per-connection/per-user rate limits, concurrency gates, timeout |
| `src/mcp/registry.ts` | `defineTool`, `runTool` wrapper, `ok`/`toolError`/`money` helpers |
| `src/mcp/duplicates.ts` | duplicate guard + per-key in-process mutex |
| `src/mcp/server.ts` | `buildMcpServer(ctx)`: registers all tools on a fresh `McpServer` |
| `src/mcp/tools/{cards,sealed,transactions,stats,profile,notifications,lookups,timeline}.ts` | tool definitions by area |
| `src/services/cardEventService.ts` | `Actor`, diffing, record/list/add-note |
| `src/services/profileService.ts` | profile get/update moved out of the route |
| `src/api/v1/mcpGrants.ts` | REST for Connected apps |
| `src/middleware/rateLimit.ts` | add exported `consumeLimit` sharing the existing stores |
| `tests/integration/*.test.ts` + `tests/integration/helpers.ts` | DB-backed tests |
| `scripts/check-mcp-auth.ts` | Phase 0 acceptance script against real Clerk |

Frontend (`frontend/`):

| Path | Responsibility |
|---|---|
| `components/app/CardHistory.tsx` | History section on the card page |
| `components/app/ConnectedApps.tsx` | Connected apps section on settings |
| `app/dashboard/collection/[id]/page.tsx` | mounts `CardHistory` |
| `app/dashboard/settings/page.tsx` | mounts `ConnectedApps` |

---

## Phase 0 — Clerk OAuth + MCP spike

### Task 0: Token verification against real Clerk, with acceptance checks

**Needs the user first:** in the Clerk dashboard for the dev instance (`major-chow-86`): enable OAuth applications, **Publish DCR support**, **Publish CIMD support**, and set the access token format to **JWT**. Stop and ask the user to do this (or to approve doing it via their browser) before Step 3. Also ask the user for `CLERK_SECRET_KEY` and `CLERK_PUBLISHABLE_KEY` for the dev instance to put in their local `.env` themselves.

**Files:**
- Create: `src/mcp/types.ts`, `src/mcp/verifyToken.ts`, `scripts/check-mcp-auth.ts`, `docs/superpowers/notes/mcp-phase0.md`
- Modify: `package.json`, `src/config/env.ts`, `.env.example`
- Test: `tests/mcpTypes.test.ts`

**Interfaces:**
- Produces (`src/mcp/types.ts`):
  - `type Permission = "read" | "write" | "delete" | "lookups"`
  - `const PERMISSIONS: readonly Permission[]`, `const DEFAULT_PERMISSIONS: Permission[] = ["read","write","lookups"]`
  - `interface VerifiedToken { clerkUserId: string; clientId: string; issuedAt: Date }`
  - `type McpTokenVerifier = (authorization: string | undefined) => Promise<VerifiedToken>`. Throws `McpAuthError`.
  - `class McpAuthError extends Error { constructor(message: string, readonly reason: "missing" | "invalid" | "revoked" | "forbidden") }`
  - `interface ClientInfo { name: string | null; verifiedDomain: string | null; redirectDomain: string | null }`
- Produces (`src/mcp/verifyToken.ts`):
  - `verifyMcpToken: McpTokenVerifier`. Accepts only Clerk `oauth_token`, audience `env.MCP_RESOURCE_URL`.
  - `describeClient(clientId: string): Promise<ClientInfo>`. `verifiedDomain` = hostname when `clientId` is an `https://` URL (CIMD); otherwise null, and `redirectDomain` comes from Clerk's client record.

- [ ] **Step 1: Branch and dependencies.** `git checkout -b feat/mcp-server`. Then `pnpm add @modelcontextprotocol/sdk@1.32.2 @clerk/mcp-tools@1.0.0`, and add whichever Clerk peer the express entry needs (`@clerk/express`, `@clerk/backend`). Pin exact versions.
- [ ] **Step 2: Env vars in `env.ts` + `.env.example`.**
  - `MCP_ENABLED` (boolean from `"true"`/`"false"`, default false)
  - `MCP_RESOURCE_URL` (url, optional)
  - `MCP_ALLOWED_ORIGINS` (string, default `"https://claude.ai,https://chatgpt.com"`)
  - `MCP_ALLOWED_USERS` (optional comma list of numeric user ids)
  - `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` (optional)
  - A Zod `superRefine`: when `MCP_ENABLED` is true, `MCP_RESOURCE_URL`, `CLERK_SECRET_KEY` and `CLERK_PUBLISHABLE_KEY` are required.
- [ ] **Step 3: Write failing test `tests/mcpTypes.test.ts`**
  - `DEFAULT_PERMISSIONS` deep-equals `["read","write","lookups"]`
  - `PERMISSIONS` deep-equals `["read","write","delete","lookups"]`
  - `new McpAuthError("x","revoked").reason === "revoked"`
- [ ] **Step 4: Implement `types.ts`; run `pnpm test`.** Expected: PASS.
- [ ] **Step 5: Implement `verifyToken.ts`.** Use Clerk's `authenticateRequest(req, { acceptsToken: "oauth_token", audience: env.MCP_RESOURCE_URL })` (see the Clerk "build MCP server" Express guide). Map to `VerifiedToken`. Record in the notes file which claim carries the client id and `iat`. Any non-authenticated state throws `McpAuthError("…","invalid")`.
- [ ] **Step 6: Write `scripts/check-mcp-auth.ts`.**
  - Inputs: env `MCP_TEST_TOKEN` (a real token, obtained by connecting MCP Inspector to a temporary local `/mcp` using Clerk's sample handler) and `MCP_TEST_SESSION_JWT` (a normal Clerk session JWT copied from the web app).
  - Prints PASS/FAIL for each of the §7.2 acceptance items:
    - valid token accepted
    - wrong issuer rejected
    - flipped signature byte rejected
    - `alg: none` / HS256 rejected
    - expired rejected
    - `nbf` in the future rejected
    - wrong audience rejected (mint via a second resource URL)
    - session JWT rejected
    - garbage string rejected
    - `clerkUserId` and `clientId` present
  - Key rotation is checked by reading the verifier's JWKS cache code path. Note it in the notes file.
- [ ] **Step 7: Run it.** `pnpm tsx scripts/check-mcp-auth.ts`. Expected: every line PASS. **If the wrong-audience check fails, STOP and report to the user (spec §7.2). Do not continue to Task 1.**
- [ ] **Step 8: Write `docs/superpowers/notes/mcp-phase0.md`.** Cover: versions pinned, the claims mapping, how `describeClient` gets the name and redirect domain for DCR vs CIMD clients, the script output, and which MCP protocol revisions SDK 1.32.2 supports.
- [ ] **Step 9: `npx tsc --noEmit && pnpm test`, then commit.** `git add -A && git commit -m "feat(mcp): phase 0 Clerk OAuth token verification + acceptance script"`

---

## Phase 1 — Data, transport, grants, wrapper

### Task 1: Local test database + schema for card_events, mcp_grants, mcp_audit_log

**Files:**
- Create: `drizzle/migrations/0007_card_events.sql`, `drizzle/migrations/0008_mcp.sql`, `tests/integration/helpers.ts`, `tests/integration/schema.int.test.ts`, `.env.test.example`
- Modify: `drizzle/schema.ts`, `drizzle.config.ts` (`OWNED_TABLES` += `card_events`, `mcp_grants`, `mcp_audit_log`), `package.json`, `.gitignore` (`.env.test`)

**Interfaces:**
- Produces (schema.ts): `cardEvents`, `mcpGrants`, `mcpAuditLog` tables (columns exactly as spec §7.3, §7.5, §7.6, plus `mcp_grants.client_redirect_domain varchar(255) null`). Also a `unique("cards_id_user_id_key").on(cards.id, cards.userId)` on `cards`, and `card_events` composite FK `(card_id, user_id) → cards(id, user_id) on delete cascade`.
  - CHECKs: `card_events.type` and `source` allowlists; `octet_length(changes::text) <= 8192`; `char_length(note) <= 2000`; `mcp_grants.permissions <@ ARRAY['read','write','delete','lookups']`; `status in ('active','revoked')`; `(status = 'revoked') = (revoked_at is not null)`; `mcp_audit_log.outcome` allowlist.
- Produces (helpers.ts):
  - `assertLocalDb(): void`. Throws unless the `DATABASE_URL` host is `localhost` or `127.0.0.1`.
  - `resetDb(): Promise<void>`. Truncates owned tables with `RESTART IDENTITY CASCADE`.
  - `makeUser(overrides?: Partial<{ clerkId: string; currency: string }>): Promise<{ id: number; clerkId: string }>`
  - `makeCard(userId: number, overrides?: Partial<CreateCardInput>): Promise<{ id: number }>`
- Produces (package.json scripts):
  - `"test:int": "node --env-file=.env.test --import tsx --test --test-concurrency=1 tests/integration/*.test.ts"`
  - `"test:db:push": "node --env-file=.env.test ./node_modules/drizzle-kit/bin.cjs push --force"`. Adjust the path if drizzle-kit's bin differs; it must read `DATABASE_URL`/`DIRECT_URL` from `.env.test`.

- [ ] **Step 1: Create the local DB.** `createdb cortinho_test` (start Postgres with `brew services start postgresql@<ver>` if needed). Write `.env.test.example`:
  - `DATABASE_URL` and `DIRECT_URL` = `postgres://localhost:5432/cortinho_test`
  - dummy `CLERK_INSTANCE=test.clerk.accounts.dev`, `CLERK_WEBHOOK_SECRET=whsec_test`
  - `NODE_ENV=test`

  Copy it to `.env.test`.
- [ ] **Step 2: Write failing `tests/integration/schema.int.test.ts`**
  - `refuses non-local db`: with `DATABASE_URL` set to a supabase-looking URL, `assertLocalDb` throws.
  - `event cannot reference another user's card`: inserting a `card_events` row with A's card id and B's user id rejects with a foreign-key violation (`23503`).
  - `grant permissions are checked`: inserting `permissions = '{read,admin}'` rejects (`23514`).
  - `revoked status needs revoked_at`: `status='revoked', revoked_at=null` rejects (`23514`).
- [ ] **Step 3: Run `pnpm test:int`.** Expected: FAIL (tables missing).
- [ ] **Step 4: Add the tables to `schema.ts`, write the two migrations matching them, run `pnpm test:db:push`.**
- [ ] **Step 5: Run `pnpm test:int`.** Expected: PASS.
- [ ] **Step 6: Commit.** `git commit -m "feat(db): card_events, mcp_grants, mcp_audit_log + local integration test harness"`

### Task 2: `/mcp` endpoint shell: kill switch, Origin check, allowlist, discovery

**Files:**
- Create: `src/mcp/http.ts`, `tests/integration/http.int.test.ts`
- Modify: `src/app.ts` (mount `mcpRouter(opts)` before `express.json()` with its own `express.json({ limit: "256kb" })`), `tests/integration/helpers.ts` (`startApp`)

**Interfaces:**
- Consumes: `McpTokenVerifier`, `McpAuthError` (Task 0).
- Produces:
  - `createApp(opts?: { mcpVerifier?: McpTokenVerifier }): Express` (default `verifyMcpToken`).
  - `mcpRouter(opts: { verifier: McpTokenVerifier; handle: McpHandler }): Router`, where `type McpHandler = (req: Request, res: Response, token: VerifiedToken, dbUserId: number) => Promise<void>`. Task 4 supplies the real handler; until then the default handler answers `501`.
  - `resolveDbUser(clerkId: string): Promise<number>`, moved from `middleware/auth.ts` to `src/services/userService.ts` and re-imported by `auth.ts`.
  - helpers: `startApp(opts?): Promise<{ url: string; close(): Promise<void> }>`, which listens on port 0.

Behaviour (in order, for `/mcp`):
1. `MCP_ENABLED` false → 404 (same envelope as the app's 404).
2. `Origin` present and not in `MCP_ALLOWED_ORIGINS` → 403. Present and allowed → CORS headers for that origin only, no credentials.
3. Verify the token. `McpAuthError` → 401 with `WWW-Authenticate: Bearer resource_metadata="<MCP_RESOURCE_URL origin>/.well-known/oauth-protected-resource/mcp"`.
4. Resolve the DB user. If `MCP_ALLOWED_USERS` is set and the id isn't in it → 403 JSON-RPC error `"Cortinho's AI connection isn't available for your account yet."`.
5. Call `handle`.

Discovery: mount Clerk's `protectedResourceMetadataHandler` and `authorizationServerMetadataHandler` at the spec §7.1 paths. Never derive URLs from `Host` or `X-Forwarded-*`.

- [ ] **Step 1: Write failing tests** in `http.int.test.ts`, with a stub verifier mapping `Bearer good-<clerkId>` → token:
  - `disabled returns 404`
  - `foreign origin is 403`: `Origin: https://evil.example`
  - `allowed origin gets cors for that origin only`: `access-control-allow-origin` equals `https://claude.ai`
  - `no token is 401 with resource metadata`: the header contains `resource_metadata=`
  - `metadata url ignores Host header`: sends `Host: evil.example` and asserts the header still uses `MCP_RESOURCE_URL`
  - `user outside allowlist is 403`
  - `body over 256kb is 413`
- [ ] **Step 2: Run `pnpm test:int`.** Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Set `env` overrides in tests by mutating the exported `env` object inside each test and restoring it after (document this in helpers).
- [ ] **Step 4: Run `pnpm test:int && pnpm test`.** Expected: PASS. The existing REST auth tests still pass after moving `resolveDbUser`.
- [ ] **Step 5: Commit.** `feat(mcp): endpoint shell with kill switch, origin check, user allowlist`

### Task 3: Connection grants

**Files:**
- Create: `src/mcp/grants.ts`, `tests/integration/grants.int.test.ts`

**Interfaces:**
- Consumes: `VerifiedToken`, `ClientInfo`, `describeClient` (Task 0), `notify` (`notificationService`).
- Produces:
  - `type Grant = { id: number; userId: number; clientId: string; clientName: string | null; clientVerifiedDomain: string | null; clientRedirectDomain: string | null; permissions: Permission[]; status: "active" | "revoked"; revokedAt: Date | null; createdAt: Date; lastUsedAt: Date | null }`
  - `resolveGrant(dbUserId: number, token: VerifiedToken, describe?: (clientId: string) => Promise<ClientInfo>): Promise<Grant>`. Reads from the DB on every call, no cache. Behaviour:
    - none → insert with `DEFAULT_PERMISSIONS` and notify (`type: "mcp_connected"`, title `"<name or domain or 'An AI app'> connected to your Cortinho account"`, body `"Review its permissions."`, url `/dashboard/settings#connected-apps`)
    - revoked and `token.issuedAt <= revokedAt` → throw `McpAuthError("This connection was signed out in Cortinho.","revoked")`
    - revoked and `issuedAt > revokedAt` → set status active and clear `revoked_at`, keep permissions, notify (`type: "mcp_reconnected"`, title `"… reconnected to your Cortinho account"`)
    - active → bump `last_used_at` only if older than 60 s
    - returns the grant
  - `missingPermissions(grant: Grant, required: Permission[]): Permission[]`
  - `listGrants(dbUserId: number): Promise<Grant[]>`
  - `updateGrantPermissions(dbUserId: number, grantId: number, permissions: Permission[]): Promise<Grant | null>`. `read` is always kept.
  - `revokeGrant(dbUserId: number, grantId: number): Promise<boolean>`

- [ ] **Step 1: Write failing tests** with a stub `describe`:
  - `new connection gets defaults and one notification`
  - `token issued before revoke is rejected`: `McpAuthError.reason === "revoked"`
  - `token issued at the same instant as revoke is rejected`
  - `reconnect keeps reduced permissions`: set `["read"]`, revoke, call with a later `iat` → permissions `["read"]`, status active, a `mcp_reconnected` notification exists
  - `new client id is a separate grant with defaults`
  - `updateGrantPermissions keeps read`: `["write"]` → `["read","write"]`
  - `user B cannot update or revoke user A's grant`: returns null/false and A's row is unchanged
  - `unknown clerk user gets a db row`: via `resolveDbUser` then `resolveGrant` (Review Focus 5)
- [ ] **Step 2: Run, see FAIL. Step 3: Implement. Step 4: Run, see PASS.**
- [ ] **Step 5: Commit.** `feat(mcp): connection grants with revoke/reconnect semantics`

### Task 4: Tool registry wrapper + audit + MCP server wiring

**Files:**
- Create: `src/mcp/registry.ts`, `src/mcp/audit.ts`, `src/mcp/server.ts`, `tests/integration/registry.int.test.ts`, `tests/registry.test.ts`
- Modify: `src/app.ts` (pass the real handler), `src/jobs/priceSnapshot.ts` (call `pruneAuditLog()` at the start of each batch, errors to logger/Sentry only)

**Interfaces:**
- Consumes: `resolveGrant`, `missingPermissions` (Task 3); `mcpRouter` handle slot (Task 2); `checkCallLimits` (Task 5). Until Task 5 lands, use a stub that always allows, and leave a `// Task 5` note.
- Produces:
  - `interface McpContext { dbUserId: number; clerkUserId: string; grant: Grant; currency: string; requestId: string; signal: AbortSignal }`
  - `interface ToolPolicy { permissions: Permission[]; destructive: boolean }`. `auditLevel` derives from the policy: `"write"` when it includes `write` or `delete`, else `"standard"`.
  - `defineTool<S extends z.ZodObject<any>>(def: { name: string; description: string; input: S; policy: ToolPolicy; run(ctx: McpContext, args: z.infer<S>): Promise<ToolResult> }): ToolDef`
  - `type ToolResult = { content: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean }`
  - `ok(data: Record<string, unknown>, summary: string): ToolResult`
  - `toolError(message: string, code: string): ToolResult`
  - `money(v: string | number | null | undefined): number | null`
  - `currencyOf(ctx: McpContext): { stored: "USD"; display: string }`
  - `runTool(tool: ToolDef, ctx: McpContext, rawArgs: unknown): Promise<ToolResult>`. Order:
    1. permissions check → `denied` audit + `toolError("Turn on '<Perm>' for this app in Cortinho → Settings → Connected apps.", "permission_denied")`
    2. limits (Task 5)
    3. for write-level tools: `auditStart` committed
    4. Zod-parse the args; invalid → `tool_error`
    5. run under a 30 s timeout
    6. map thrown errors → `toolError("Something went wrong.", "internal")`, plus Sentry
    7. `auditFinish` for write-level tools, or `auditRecord` (best effort) for standard-level tools. Denied and rate-limited calls use `auditRecord` whatever their level.
  - `allTools(): ToolDef[]`: the registry list. Each `tools/*.ts` exports an array; `server.ts` concatenates them.
  - `buildMcpServer(ctx: McpContext): McpServer`. It registers every tool with annotations `{ readOnlyHint: !permissions.some(p => p === "write" || p === "delete"), destructiveHint: policy.destructive }`.
  - `handleMcp: McpHandler`. It loads the grant and the user currency, builds the server, and connects a `StreamableHTTPServerTransport({ sessionIdGenerator: undefined })` per request.
  - audit:
    - `auditStart(ctx, tool, permissions): Promise<number>`
    - `auditFinish(id: number, r: { outcome; errorCode?; targetIds?; durationMs })`
    - `auditRecord(ctx, tool, permissions, r)`: one insert, best effort, `void` + catch
    - `pruneAuditLog(now?: Date): Promise<number>`: deletes rows older than 90 days in batches of 5,000 until fewer than 5,000 are deleted, and returns the total
  - Tool handlers report touched ids by returning `structuredContent.targetIds?: Record<string, number | number[]>`. `runTool` moves it into the audit row and strips it from the response.
  - helpers (`tests/integration/helpers.ts`): `ctxFor(userId: number, permissions: Permission[], opts?: { clientId?: string }): Promise<McpContext>`. It creates or updates a real grant row so audit and duplicate queries work. Later tasks call tools as `runTool(findTool("<name>"), ctx, args)`, where `findTool(name: string): ToolDef` is exported from `registry.ts`.

- [ ] **Step 1: Write failing unit test `tests/registry.test.ts`**
  - `money converts numeric strings`: `money("12.50") === 12.5`, `money(null) === null`
  - `no tool input has an identity field`: walk `allTools()` and assert no key in any `input.shape` matches `/^(user_?id|dbUserId|clerkId)$/i`. It passes vacuously now and guards every later task.
- [ ] **Step 2: Write failing integration tests** in `registry.int.test.ts`. Register test-only tools through a `__testTools` hook on the registry (only allowed when `NODE_ENV === "test"`):
  - `read-only grant calling a write tool is denied and audited`: outcome `denied`, permissions_required `{write}`
  - `tool needing write+lookups with only write is denied`
  - `write tool leaves a started row before its handler runs`: the handler throws; the audit row exists with outcome `error`; a second test kills mid-handler by having the handler read the audit table and assert a `started` row is visible
  - `invalid args are a tool error, not a crash`
  - `tool over 30s times out`: use a fake 50 ms timeout via the `__testTimeoutMs` hook
  - `end-to-end over HTTP`: `startApp` + MCP SDK `Client` + `StreamableHTTPClientTransport` with the stub token → `listTools` includes the test tool; `callTool` returns structured content
  - `pruneAuditLog deletes only rows older than 90 days, in batches`: seed 12,000 old + 3 new → returns 12,000, and 3 remain
- [ ] **Step 3: Run, see FAIL. Step 4: Implement. Step 5: Run `pnpm test && pnpm test:int`, see PASS.**
- [ ] **Step 6: Commit.** `feat(mcp): tool registry wrapper with permission checks, durable write audit, stateless transport`

### Task 5: Rate limits and concurrency

**Files:**
- Create: `src/mcp/limits.ts`, `tests/integration/limits.int.test.ts`
- Modify: `src/middleware/rateLimit.ts`, `src/mcp/registry.ts` (replace the Task 4 stub)

**Interfaces:**
- Produces (`rateLimit.ts`): `consumeLimit(name: string, key: string, max: number, windowMs: number): Promise<{ ok: boolean; retryAfterSec: number }>`.
  - It uses one store per name, created by the same `limit()` store factory (Redis `rl:<name>:` prefix, or a memory store).
  - Existing limiters build their stores through the same factory, so `consumeLimit("psa", clerkUserId, env.PSA_RATE_LIMIT_MAX, env.RATE_LIMIT_WINDOW_MS)` shares the web app's PSA counter. Do the same for `ai`, `cgc` and `api`.
  - It is skipped (always ok) when `NODE_ENV === "test"` unless `opts.enforceInTest` is set.
- Produces (`limits.ts`):
  - `checkCallLimits(ctx: McpContext): Promise<{ ok: true; release(): void } | { ok: false; retryAfterSec: number }>`. It checks `mcpConn` (key `${userId}:${clientId}`, 60/min) and `mcpUser` (key userId, 120/min), then takes a per-user slot (max 4) and a global slot (max 20). It releases both in `finally` inside `runTool`.
  - `// ponytail: in-process concurrency counters; Render runs one instance. Move to Redis INCR/DECR with TTL if we scale out.`
  - Over a limit → `toolError("Too many requests from this app. Try again in <n>s.", "rate_limited")`, audit outcome `rate_limited`.

- [ ] **Step 1: Write failing tests** with `enforceInTest`:
  - `61st call in a minute from one connection is limited`
  - `two connections of one user share a 120/min ceiling`: 60+60 ok, the next is limited
  - `fifth concurrent call for a user is limited`: 5 calls whose handlers await a shared promise
  - `slots are released after errors`: the handler throws 10 times, then a call succeeds
- [ ] **Step 2: FAIL → implement → PASS (`pnpm test && pnpm test:int`).**
- [ ] **Step 3: Commit.** `feat(mcp): per-connection, per-user and concurrency limits`

---

## Phase 2 — Read tools

### Task 6: Move route-held logic into services

**Files:**
- Create: `src/services/profileService.ts`, `tests/integration/services.int.test.ts`
- Modify: `src/api/v1/profile.ts`, `src/api/v1/sealed.ts`, `src/services/sealedService.ts`

**Interfaces:**
- Produces:
  - `updateProfileSchema`: moved verbatim from `profile.ts`.
  - `getProfile(userId: number)`: same columns and cache as the route.
  - `updateProfile(userId: number, input): Promise<User | { error: "username_taken" }>`. It lowercases the username, checks conflicts, and invalidates `CacheKey.userProfile`.
  - `logSealedPrice(userId: number, sealedId: number, value: number, source: "manual" | "pricecharting" | "import", note?: string): Promise<SealedPriceEntry | null>`. It does the insert + `currentValue` update in **one** `db.transaction`, scoped by `userId`.
  - Routes become thin callers with identical responses.

- [ ] **Step 1: Failing tests.**
  - `updateProfile rejects a taken username case-insensitively`
  - `logSealedPrice returns null for another user's product and writes nothing`
  - `logSealedPrice updates currentValue`
- [ ] **Step 2: FAIL → implement → PASS. Step 3: `npx tsc --noEmit`. Step 4: Commit.** `refactor: move profile and sealed price logging into services`

### Task 7: Read tools + read isolation matrix

**Files:**
- Create: `src/mcp/tools/cards.ts`, `src/mcp/tools/sealed.ts`, `src/mcp/tools/transactions.ts`, `src/mcp/tools/stats.ts`, `src/mcp/tools/profile.ts`, `src/mcp/tools/notifications.ts`, `tests/integration/read-tools.int.test.ts`
- Modify: `src/mcp/server.ts`

**Interfaces:**
- Consumes: `defineTool`, `ok`, `toolError`, `money`, `currencyOf` (Task 4); the service functions named in spec §7.4.
- Produces these tools, all `policy: { permissions: ["read"], destructive: false }`:
  - `list_cards`: `listCardsSchema` minus nothing, plus `search` max 200.
  - `get_card({ cardId })`, `get_card_price_history({ cardId })`
  - `list_sealed`, `get_sealed({ sealedId })`, `get_sealed_price_history({ sealedId })`
  - `list_transactions`, `get_transaction({ transactionId })`, `get_transaction_summary({})`
  - `get_dashboard_stats({})`, `get_collection_summary({})`, `get_portfolio_timeline({ days })` (7–365, default 90)
  - `get_profile({})`
  - `list_notifications({ limit })` (1–50, default 20)
- Not found → `toolError("Card <id> not found.", "not_found")` (same shape for every entity).
- List results: `{ items, total, page, pageSize, currency }`.
- Every money field goes through `money()`.

- [ ] **Step 1: Write failing tests**, calling through `runTool` with a ctx built by a helper `ctxFor(userId, permissions)`:
  - `money fields are numbers` (Review Focus 1): `get_card` on a card with `currentValue: 12.5` returns `12.5` as a number, plus `currency.display` equal to the user's currency.
  - `search is capped and literal` (Review Focus 3): a 201-char search → `tool_error`. A search of `%` matches only names containing a literal `%`. If `listCards` uses `ilike` with raw input, fix it there by escaping `%`, `_`, `\`.
  - **Read isolation matrix:** user B with all permissions calls `get_card`, `get_card_price_history`, `get_sealed`, `get_sealed_price_history` and `get_transaction` with user A's ids. Each returns `not_found`. `list_*` for B contains none of A's ids.
  - `list_cards paginates`: 25 cards, pageSize 10, page 3 → 5 items, total 25.
- [ ] **Step 2: FAIL → implement → PASS (`pnpm test && pnpm test:int`).**
- [ ] **Step 3: Manual smoke.**
  - Start `MCP_ENABLED=true pnpm run dev` with real Clerk keys.
  - `npx @modelcontextprotocol/inspector`, connect to `http://localhost:3001/mcp`, complete OAuth, call `list_cards`.
  - Note the result in `docs/superpowers/notes/mcp-phase0.md`.
- [ ] **Step 4: Commit.** `feat(mcp): read tools with isolation tests`

---

## Phase 3 — Card timeline

### Task 8: Card event service

**Files:**
- Create: `src/services/cardEventService.ts`, `tests/cardEvents.test.ts`, `tests/integration/card-events.int.test.ts`

**Interfaces:**
- Produces:
  - `type Actor = { source: "web" | "mcp" | "import" | "system"; clientName?: string | null }`, with `const WEB: Actor = { source: "web" }`
  - `const TRACKED_FIELDS`: the allowlist from spec §7.5, as card property names: `name, category, player, team, year, setName, cardNumber, parallel, serialNumber, isRookie, isAutographed, isPatch, isGraded, gradeCompanyId, gradeValue, certNumber, condition, purchasePrice, currentValue, targetPrice, purchaseDate, acquisitionMethod, priceSource, imageUrl, imageBackUrl, notes, status, isPublic, justtcgCardId`
  - `diffCard(before: Card, after: Card): Record<string, { from: unknown; to: unknown }> | null`. Tracked fields only; numeric strings compared as numbers; null if nothing changed.
  - `eventTypeFor(changes): "status_changed" | "graded" | "visibility_changed" | "updated"`. `status` changed → `status_changed`; any grade field → `graded`; only `isPublic` → `visibility_changed`; else `updated`.
  - `type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]`
  - `recordCardEvent(tx: Tx | typeof db, e: { cardId: number; userId: number; type: CardEventType; actor: Actor; changes?: object | null; note?: string | null; occurredAt?: Date }): Promise<void>`. Truncates `changes` values so the JSON stays ≤ 8 kB: long strings are cut to 500 chars with `…`.
  - `listCardEvents(userId: number, cardId: number, opts: { page: number; pageSize: number }): Promise<{ items: CardEvent[]; total: number } | null>`. null if the card isn't the user's (including soft-deleted cards).
  - `addCardNote(userId: number, cardId: number, input: { note: string; occurredAt?: Date }, actor: Actor): Promise<CardEvent | null>`. Validates note length 1–2,000, and `occurredAt` ≤ now and ≥ card `createdAt` minus 50 years. Out of range → `throw new ValidationError(...)`, using the existing error type in `middleware/errorHandler.ts` if one exists, else add one there.

- [ ] **Step 1: Failing unit tests (`tests/cardEvents.test.ts`).**
  - `diff ignores untracked fields`: only `updatedAt` changed → null
  - `diff compares numeric strings by value`: `"12.50"` vs `12.5` → null
  - `status change is status_changed`
  - `grade change is graded`
  - `visibility only is visibility_changed`
- [ ] **Step 2: Failing integration tests.**
  - `listCardEvents is null for another user's card`
  - `addCardNote rejects a future date`
  - `addCardNote rejects 2001 chars`
  - `changes over 8kB are truncated, not rejected`: a 20 kB `notes` diff stores ≤ 8,192 bytes
- [ ] **Step 3: FAIL → implement → PASS. Step 4: Commit.** `feat(timeline): card event service`

### Task 9: Write events from every card write path

**Files:**
- Modify:
  - `src/services/cardService.ts`: `createCard`, `bulkCreateCards`, `updateCard`, `bulkUpdateCards`, `bulkSoftDeleteCards`, `softDeleteCard`, `logPrice`
  - `src/services/importService.ts`
  - `src/services/tidyService.ts`
  - `src/services/transactionService.ts`: `createTransaction` with a `cardId`
  - `src/api/v1/*.ts` callers
- Create: `tests/integration/card-write-paths.int.test.ts`

**Interfaces:**
- Consumes: `Actor`, `WEB`, `recordCardEvent`, `diffCard`, `eventTypeFor` (Task 8).
- Produces: each listed service function gains a trailing optional `actor: Actor = WEB` parameter. Existing callers stay valid.
  - Each function wraps its writes + `recordCardEvent` in one `db.transaction`.
  - Event types: create → `created`; soft delete → `deleted`; `logPrice` → `price_logged` with `changes: { currentValue: { from, to } }` and the note; transaction with a card → `transaction` with `note: "<type> <price> USD"`.
  - Import passes `{ source: "import" }`. Tidy apply passes `{ source: "web" }` from the route, and `{ source: "system" }` from `scripts/tidy-card-names.ts`.
  - `tidyService` applies through `updateCard(c.userId, c.id, patch, actor)` instead of the direct `db.update`.
  - `alertService` is unchanged (it only touches the excluded `targetAlertedAt`).
  - The hourly `priceSnapshot` writes no events.
- [ ] **Step 1: Run the inventory.** `grep -rnE "(insert|update|delete)\(cards\)" src scripts`. Paste the list into the commit message body. Any path not listed above gets an event too, plus a test.
- [ ] **Step 2: Failing tests, one per path.** Each asserts exactly one `card_events` row with the right `type` and `source`:
  - `createCard writes created/web`
  - `updateCard writes only changed tracked fields`
  - `updateCard with no tracked change writes nothing`
  - `bulkUpdateCards writes one event per updated card`
  - `softDeleteCard writes deleted`
  - `bulkSoftDeleteCards writes one per card`
  - `logPrice writes price_logged`
  - `importCards writes created/import per row`
  - `tidy apply writes updated`
  - `createTransaction with cardId writes transaction`
  - `event and change roll back together`: force `recordCardEvent` to throw with a test hook → the card is unchanged
- [ ] **Step 3: FAIL → implement → PASS (`pnpm test && pnpm test:int`). Step 4: Commit.** `feat(timeline): record card events on every write path`

### Task 10: Timeline REST endpoints

**Files:**
- Modify: `src/api/v1/cards.ts`
- Test: `tests/integration/timeline-rest.int.test.ts`

**Interfaces:**
- Produces:
  - `GET /api/v1/cards/:id/events?page&pageSize` → `{ items, total }`. 404 when `listCardEvents` returns null.
  - `POST /api/v1/cards/:id/events { note, occurredAt? }` → 201 event. 400 on validation. Actor `WEB`.
  - Event item JSON: `{ id, type, source, clientName, changes, note, occurredAt, createdAt }`.
- [ ] **Step 1: Failing tests,** using a stub `requireAuth`: add a `createApp({ restAuthStub })` option, allowed only in `NODE_ENV=test`, mirroring Task 2.
  - `GET events of own card`
  - `GET events of another user's card is 404`
  - `POST note returns 201 and appears in GET`
- [ ] **Step 2: FAIL → implement → PASS. Step 3: Commit.** `feat(timeline): REST endpoints for card events`

### Task 11: Frontend History section

**Repo:** `frontend/` on branch `feat/mcp-server`.

**Files:**
- Create: `components/app/CardHistory.tsx`
- Modify: `app/dashboard/collection/[id]/page.tsx` (render below the Notes/Details sections, before Transactions)

**Interfaces:**
- Consumes: the Task 10 endpoints via `apiGet`/`apiPost` from `lib/api-fetch.ts`; the token from `useAuth().getToken()`.
- Produces: `<CardHistory cardId={number} />`.
  - Lists events newest first, 20 per page with "Show more".
  - Each row: a sentence describing the event, the source label (`Web`, the MCP `clientName` or "AI app", `Import`, `System`), and a relative time.
  - Field changes render as "Grade 9 → 10".
  - Money values render through `formatMoney` with `useCurrency((s) => s.rate)`.
  - An "Add a note" textarea (max 2,000, live count) posts and prepends the result.
- [ ] **Step 1: Read `frontend/DESIGN.md` §9 and the existing panels in the card page; reuse `ha-panel`, `ha-panel__head`, `ha-panel__body`, `ha-row`, `ha-input--box`, `ha-btn`.**
- [ ] **Step 2: Implement.** Empty state: "No history yet. Changes from now on show up here."
- [ ] **Step 3: `pnpm run lint && pnpm run build`.** Expected: no errors.
- [ ] **Step 4: Manual check.** Run backend + frontend, edit a card's grade in the web app → the History row "Grade 9 → 10 · Web" appears; add a note → it appears at the top.
- [ ] **Step 5: Commit** (frontend repo). `feat: card history timeline`

---

## Phase 4 — Write tools

### Task 12: Card, wishlist, price and timeline write tools + duplicate guard

**Files:**
- Create: `src/mcp/duplicates.ts`, `src/mcp/tools/timeline.ts`, `tests/integration/write-tools-cards.int.test.ts`
- Modify: `src/mcp/tools/cards.ts`, `src/mcp/server.ts`

**Interfaces:**
- Consumes: Task 9 service signatures with `actor`, Task 8 `addCardNote`/`listCardEvents`.
- Produces:
  - `mcpActor(ctx: McpContext): Actor` = `{ source: "mcp", clientName: ctx.grant.clientName ?? ctx.grant.clientVerifiedDomain }`
  - `withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T>`: an in-process promise-chain mutex. `// ponytail: per-process lock; switch to pg_advisory_xact_lock if we run more than one instance.`
  - `findRecentDuplicate(ctx: McpContext, tool: string, matches: (targetIds: Record<string, unknown>) => Promise<number | null>): Promise<number | null>`. It reads this grant's `ok` audit rows for `tool` from the last 2 minutes and returns the first matching record id.
  - Tools:
    - `create_card` (write; input = `createCardSchema` + `allowDuplicate?: boolean`; duplicate = same name, setName, cardNumber, gradeCompanyId, gradeValue)
    - `update_card({ cardId, ...updateCardSchema })` (write)
    - `set_card_visibility({ cardId, isPublic })` (write)
    - `set_target_price({ cardId, targetPrice: number | null })` (write)
    - `log_card_price({ cardId, value > 0, note? ≤ 256, allowDuplicate? })` (write; duplicate = same card and value; source fixed `"manual"`)
    - `get_card_timeline({ cardId, page, pageSize })` (read)
    - `add_card_log({ cardId, note, occurredAt?: ISO date-time string })` (write)
  - Each create/duplicate path runs inside `withKeyLock(\`${grant.id}:${tool}\`)` covering guard + create.
  - A duplicate returns the existing record plus `duplicateOf: <id>` and the summary `"Already created 1 minute ago; returned the existing card. Pass allowDuplicate to create another."`.
  - Handlers return `targetIds` (e.g. `{ cardId }`).
- [ ] **Step 1: Failing tests.**
  - `create_card then get_card_timeline shows created by the client`: event `source === "mcp"`, `clientName` set
  - `update on a deleted card is not_found` (Review Focus 2)
  - `same create_card twice returns duplicateOf`
  - `allowDuplicate creates a second card`
  - `parallel duplicate creates make one record` (Review Focus 4): `Promise.all` of two identical `create_card` calls → one card, and one result has `duplicateOf`
  - `duplicates are per connection`: the same create from a second grant of the same user creates a new card
  - **Write isolation matrix:** user B, full permissions, against A's ids: `update_card`, `set_card_visibility`, `set_target_price`, `log_card_price`, `add_card_log` → all `not_found`, A's card and events unchanged
- [ ] **Step 2: FAIL → implement → PASS. Step 3: Commit.** `feat(mcp): card write tools, timeline tools, duplicate guard`

### Task 13: Sealed, transaction, profile and notification write tools

**Files:**
- Modify: `src/mcp/tools/sealed.ts`, `src/mcp/tools/transactions.ts`, `src/mcp/tools/profile.ts`, `src/mcp/tools/notifications.ts`
- Test: `tests/integration/write-tools-other.int.test.ts`

**Interfaces:**
- Consumes: `withKeyLock`, `findRecentDuplicate`, `mcpActor` (Task 12); `updateProfile`, `logSealedPrice` (Task 6).
- Produces (all write):
  - `create_sealed` (+ `allowDuplicate`; duplicate = same name, setName, productType)
  - `update_sealed({ sealedId, ... })`
  - `log_sealed_price({ sealedId, value, note?, allowDuplicate? })`
  - `create_transaction` (`createTransactionSchema` + `markCardSold?: boolean` default false + `allowDuplicate?`; duplicate = same cardId, type, price, transactionDate). With `markCardSold` and type `sell`, it also calls `updateCard(userId, cardId, { status: "sold" }, actor)`. The card must belong to the user, else `not_found` and no transaction is written; check it first.
  - `update_transaction({ transactionId, ... })`
  - `update_profile` (input = `updateProfileSchema`; `username_taken` → `toolError("That username is taken.", "conflict")`)
  - `mark_notifications_read({ ids?: number[] ≤ 200 })`
- [ ] **Step 1: Failing tests.**
  - `create_transaction with markCardSold marks the card sold and writes both events`
  - `create_transaction against another user's card is not_found and writes nothing`
  - `same create_transaction twice returns duplicateOf`
  - `update_profile username conflict is a tool error`
  - `mark_notifications_read cannot touch another user's notifications`
  - **Isolation:** `update_sealed`, `log_sealed_price`, `update_transaction` on A's ids from B → `not_found`
- [ ] **Step 2: FAIL → implement → PASS. Step 3: Commit.** `feat(mcp): sealed, transaction, profile, notification write tools`

---

## Phase 5 — Delete and bulk

### Task 14: Soft delete and bulk tools

**Files:**
- Modify: `src/mcp/tools/cards.ts`, `src/mcp/tools/sealed.ts`, `src/services/cardService.ts` (bulk functions return ids, not counts; update REST callers to `.length`)
- Test: `tests/integration/delete-bulk.int.test.ts`

**Interfaces:**
- Produces:
  - `bulkUpdateCards(...)` / `bulkSoftDeleteCards(...)` → `Promise<number[]>` (updated ids)
  - Tools:
    - `delete_card({ cardId })` (`permissions: ["delete"], destructive: true`)
    - `delete_sealed({ sealedId })` (delete, destructive)
    - `bulk_update_cards({ cardIds: 1–50, patch: { status?, isPublic? } })` (write)
    - `bulk_delete_cards({ cardIds: 1–50 })` (delete, destructive)
  - Bulk result: `{ requested, succeeded, results: [{ id, ok: true } | { id, ok: false, error: "not_found" }] }`, in input order, ids deduplicated first.
- [ ] **Step 1: Failing tests.**
  - `grant without delete cannot delete`: denied, card intact
  - `delete_card soft-deletes and get_card is then not_found`
  - `bulk_delete mixes own, foreign, missing and already-deleted ids`: own → ok; the others → `not_found`; foreign card intact; no hint of ownership in the output
  - `bulk over 50 ids is a validation tool_error`
  - `bulk_update writes one event per changed card`
- [ ] **Step 2: FAIL → implement → PASS. Step 3: Commit.** `feat(mcp): soft delete and bulk tools with per-item results`

---

## Phase 6 — Lookups

### Task 15: Lookup tools on shared limiters

**Files:**
- Create: `src/mcp/tools/lookups.ts`
- Test: `tests/integration/lookups.int.test.ts`

**Interfaces:**
- Consumes: `consumeLimit` (Task 5); `lookupPrices` (`ebayService`); `searchCards`/`getCard`/`pickVariant` (`justTcgService`); `psaService.lookupCert`, `cgcService.lookupCert`; `updateCard` with actor.
- Produces:
  - `lookup_market_price({ query, grade? })` (lookups): eBay limiter key = the `api` limiter for now. If `prices.ts` has its own limiter, reuse its name.
  - `search_justtcg({ query, game? })`, `get_justtcg_price({ justtcgCardId, grade?, condition? })` (lookups)
  - `link_card_to_justtcg({ cardId, justtcgCardId })` (`["write","lookups"]`): verifies the id exists via `justTcgService.getCard` before saving
  - `lookup_psa_cert({ certNumber })` (lookups, limiter `psa`)
  - `lookup_cgc_cert({ certNumber })` (lookups, limiter `cgc`)
  - Each calls `consumeLimit(<name>, ctx.clerkUserId, <same max as the web limiter>, env.RATE_LIMIT_WINDOW_MS)` first. The key is the Clerk id because that's what the web limiters key on, so counters are shared.
  - Not configured (`isPsaConfigured()` false, or JustTCG 503) → `toolError("<Service> lookups aren't set up on this server.", "unavailable")`.
- [ ] **Step 1: Check timeouts.** In `ebayService`, `justTcgService`, `psaService` and `cgcService`, confirm every `fetch` has a timeout (`AbortSignal.timeout`). Add `AbortSignal.timeout(15_000)` where missing.
- [ ] **Step 2: Failing tests.** Stub the services with a module-level override hook, or inject via `ctx` if simpler; choose one and use it for all.
  - `PSA lookups share the web limiter`: exhaust with `consumeLimit("psa", clerkId, …)` directly → the tool returns `rate_limited`
  - `unconfigured PSA is unavailable`
  - `link_card_to_justtcg with an unknown id is not_found and the card is unchanged`
- [ ] **Step 3: FAIL → implement → PASS. Step 4: Commit.** `feat(mcp): lookup tools on shared per-user limiters`

---

## Phase 7 — Connected apps

### Task 16: Grants REST API

**Files:**
- Create: `src/api/v1/mcpGrants.ts`
- Modify: `src/api/v1/router.ts` (`v1.use("/mcp/grants", mcpGrantsRouter)`), `src/mcp/grants.ts`, `src/mcp/http.ts`, `src/mcp/types.ts` (reason `"blocked"`), Task 3 grant tests
- Test: `tests/integration/grants-rest.int.test.ts`

**Interfaces:**
- Consumes: `listGrants`, `updateGrantPermissions`, `revokeGrant` (Task 3).
- Produces:
  - `GET /api/v1/mcp/grants` → `Grant[]` serialised as `{ id, clientName, clientVerifiedDomain, clientRedirectDomain, permissions, status, createdAt, lastUsedAt, revokedAt }`. Never `clientId` in full for DCR clients; for CIMD, `clientId` is the URL and may be shown.
  - `PATCH /api/v1/mcp/grants/:id { permissions: Permission[] }` → the grant, or 404.
  - `DELETE /api/v1/mcp/grants/:id` → `{ revoked: true }`, or 404.
  - `POST /api/v1/mcp/grants/:id/restore` ("Allow again") → the grant (active, earlier permissions, `tokens_valid_after` kept), or 404. Idempotent on an active grant.
  - **Revoke semantics change (spec §7.3, decided by the user 2026-12-11):** in `src/mcp/grants.ts` remove the reactivate-on-fresh-token path and the `mcp_reconnected` notification; a revoked grant throws a new `McpAuthError` reason `"blocked"`, which `src/mcp/http.ts` maps to **403** with the spec's message and **no** `WWW-Authenticate` header. `tokens_valid_after` on an active grant still gives 401 + challenge. Add `restoreGrant(userId, grantId)` to grants.ts. Update the Task 3 tests that expect reactivation.
  - Also `GET /api/v1/mcp/info` → `{ enabled: boolean, url: string | null }` for the setup instructions. `enabled` is false when `MCP_ENABLED` is off or the user isn't in `MCP_ALLOWED_USERS`.
- [ ] **Step 1: Failing tests** (REST auth stub from Task 10):
  - `lists only own grants`
  - `PATCH another user's grant is 404`
  - `revoke via REST blocks the next MCP call`: full HTTP round trip; a token with `iat` before the revoke → 403 without `WWW-Authenticate`; a token with `iat` after the revoke → still 403, grant still revoked
  - `restore via REST`: after restore, an old token (`iat` before the revoke) → 401 with challenge; a fresh token → 200 and the grant has its pre-revoke permissions
  - `restore another user's grant is 404`
  - `info reports disabled for users outside the allowlist`
- [ ] **Step 2: FAIL → implement → PASS. Step 3: Commit.** `feat(mcp): connected apps REST API`

### Task 17: Connected apps UI

**Repo:** `frontend/`, branch `feat/mcp-server`.

**Files:**
- Create: `components/app/ConnectedApps.tsx`
- Modify: `app/dashboard/settings/page.tsx` (add the `Panel` with `id="connected-apps"` so the notification link anchors to it)

**Interfaces:**
- Consumes: the Task 16 endpoints.
- Produces: `<ConnectedApps />`, with:
  - **Connect section** (only if `info.enabled`): the server URL with the existing `CopyButton`, and three short instruction blocks:
    - Claude: "Settings → Connectors → Add custom connector, paste the URL"
    - Claude Code: `claude mcp add --transport http cortinho <url>`, with a copy button
    - Other apps: "Add a remote MCP server with this URL; you'll sign in with your Cortinho account"
  - If not enabled: one line, "AI connections aren't available for your account yet."
  - **Connections list**, per grant:
    - Title: the verified domain (with a small "Verified" tag), or "Unverified app".
    - The self-reported name in quotes, muted.
    - For DCR clients, "via <redirect domain>".
    - Connected date and last used, relative.
    - Four `SettingRow`s with the existing `Switch`:
      - Read: always on, disabled. "See your cards, sealed products, transactions and stats."
      - Write: "Add and edit cards, prices, notes and transactions."
      - Delete: "Move cards and sealed products to the bin." Off by default.
      - Lookups: "Check eBay, JustTCG, PSA and CGC prices and certs. Uses your lookup limits."
    - A "Disconnect" button, with an inline confirm (not a browser dialog): "It loses access until you allow it again here."
  - Revoked grants show "Disconnected" with no switches and an "Allow again" button (`POST …/restore`); after it, the app has its earlier permissions and must sign in again.
  - Toggling sends a PATCH and reverts on failure with an error line.
- [ ] **Step 1: Implement using the settings page's existing `Panel`, `SettingRow`, `Switch`, `CopyButton`.** Export them from the page file if needed, or move them to `components/app/settings-ui.tsx` if importing from a page file is awkward.
- [ ] **Step 2: `pnpm run lint && pnpm run build`.**
- [ ] **Step 3: Manual check.** Connect Claude Code to local `/mcp`:
  - The notification bell shows "… connected to your Cortinho account".
  - The connection appears with Read/Write/Lookups on.
  - Turn Write off; `create_card` from Claude Code returns the "Turn on 'Write'" message.
  - Disconnect; the next call fails with the "disconnected" message, also after Claude Code re-authenticates. Allow again; after signing in, calls work with the earlier permissions.
  - Reconnect; Write is still off.
- [ ] **Step 4: Commit** (frontend). `feat: connected apps settings`

### Task 18: Docs, env, end-to-end check

**Files:**
- Modify: `/Users/noumanusman/Documents/Cortinho/CLAUDE.md`. This top-level file isn't in a repo; edit it in place.
- Modify: `backend/.env.example` (verify complete).
- Modify: `docs/superpowers/notes/mcp-phase0.md` (final results).

- [ ] **Step 1: Add an "MCP server" section to `CLAUDE.md`** under Backend architecture, 8–12 lines covering:
  - the `/mcp` route and `MCP_ENABLED`/`MCP_ALLOWED_USERS`
  - Clerk OAuth (CIMD+DCR, JWT tokens, audience)
  - `mcp_grants` as the authority
  - the registry wrapper order
  - the audit rules
  - `card_events` written in services with `Actor`
  - `pnpm test:int` + `.env.test` (local Postgres only)
  - the migrations 0007/0008 to apply manually
- [ ] **Step 2: Full run.** `pnpm test && pnpm test:int && npx tsc --noEmit` (backend), `pnpm run lint && pnpm run build` (frontend). Expected: all green; paste the counts into the notes file.
- [ ] **Step 3: End-to-end with real clients** on local backend + Clerk dev:
  - MCP Inspector: list tools, `create_card`, `get_card_timeline`.
  - Claude Code: `claude mcp add --transport http cortinho http://localhost:3001/mcp`, then ask it to "add a PSA 10 Charizard Base Set to my wishlist with a target of $500" and confirm the card + `created` event + audit rows.
  - Record which protocol revision each client negotiated.
- [ ] **Step 4: Commit** (backend). `docs(mcp): CLAUDE.md section, env example, phase notes`

---

## Not in this plan (by spec)

- Production Clerk migration. Public MCP launch is blocked on it.
- `delete_transaction`, transaction voiding.
- Personal API keys, MCP resources/prompts, sealed timeline, AI scan/import over MCP, per-provider global budgets.
- Independent security review before destructive tools are enabled for anyone but the owner. The user arranges it after Task 18.

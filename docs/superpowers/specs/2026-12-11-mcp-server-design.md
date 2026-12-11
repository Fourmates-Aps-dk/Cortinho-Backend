# Cortinho MCP Server — Design

Date: 2026-12-11 · Status: **approved by the user** (default permissions read + write + lookups confirmed after external review)

## 1. Intent

Let every Cortinho user connect their own account to any MCP-capable AI client (Claude.ai, Claude Desktop, Claude Code, ChatGPT and others) and manage their collection by talking to it: add a card, look one up, log a price, record a sale, check P/L, look up a cert, and so on. Basic CRUD over everything a user owns must be covered.

It has to be "enterprise grade": real sign-in per user, per-connection permissions the user controls, no cross-user data access, an audit trail, rate limits, and the ability to revoke a connection at any time.

## 2. Goals

1. One remote MCP endpoint, `https://<api-host>/mcp`, that any spec-compliant client can add by URL.
2. Sign-in with the user's normal Cortinho (Clerk) account via OAuth 2.1 with discovery and dynamic client registration, so clients like Claude.ai can connect with no manual keys.
3. Tools covering CRUD for cards (collection and wishlist), sealed products, transactions, price history, a new per-card timeline, profile and notifications, plus read tools for stats, price lookups and grading-cert lookups (§6).
4. Per-connection permissions (read, write, delete, external lookups) that the user can view, change and revoke in Cortinho.
5. Every tool call audited: user, client, tool, outcome, duration.
6. A **card timeline** (`card_events`) that records every change to a card from any source (web app, MCP, import, system jobs) plus free-form log entries, shown on the card page.

## 3. Non-goals (v1)

- AI card scan (image in) through MCP, CSV/eBay import, tidy-names, image upload, push-subscription management. These stay web-only.
- Personal API keys / static bearer tokens for scripts. Can be added later on the same permission model.
- MCP resources, prompts, sampling or subscriptions. v1 is tools only.
- A timeline for sealed products. Cards only in v1.
- Admin tools (cross-user). The MCP server never acts across users.
- Splitting MCP into its own service.

## 4. Anti-goals (failure even if it "works")

- Any path where a tool argument picks the user. The user comes only from the verified token.
- A connection whose access the user can't see or revoke from Cortinho.
- Hard-deleting anything through MCP (cards, sealed products, transactions).
- Tools that bypass the service layer and write to tables directly, so web and MCP behave differently.
- Leaking secrets, tokens or other users' data into tool output or logs.
- Making the existing REST API or web app slower or less reliable.

## 5. Constraints

- Backend: Express 5, Drizzle, Postgres (Supabase), Redis optional, deployed on Render, ESM with `.js` import suffixes, env validated in `src/config/env.ts`.
- Existing REST auth (`src/middleware/auth.ts`) verifies Clerk **session JWTs** manually against JWKS. MCP needs Clerk **OAuth access tokens**, a different token type. REST auth stays unchanged.
- Business logic lives in `src/services/*` and is already scoped by `userId`. MCP tools must call these, not duplicate them.
- Migrations after 0001 are handwritten idempotent SQL applied manually. New tables must be added to `OWNED_TABLES` in `drizzle.config.ts`.
- Production currently runs on a Clerk **development** instance (console warning on cortinho.vercel.app). Decided 2026-12-11: MCP opens to all users on the development instance (MCP_PUBLIC=true); a production Clerk instance is a later project.
- External price/cert APIs are rate-limited and some are paid per call (parse.bot, JustTCG free tier 100/day). MCP must reuse the existing per-user limiters for them.
- Frontend follows the Holo design system (`frontend/DESIGN.md`, `components/app/app.css`). No Tailwind colour utilities.

## 6. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | `/mcp` route inside the existing Express backend. Clerk issues OAuth tokens (`@clerk/mcp-tools`). Tools call `src/services/*` directly with the token's user. | One deploy, shared DB/cache/limiters/logging/Sentry. MCP load shares the process with the web API; acceptable now, split later if needed. |
| B | Separate MCP service that forwards each tool to `/api/v1/*` with the user's token. | Clean isolation, but a second deploy, an extra hop per call, REST must also accept OAuth tokens, more to keep in sync. |
| C | Our own OAuth authorization server plus personal API keys. | Full control, but weeks of security-critical code to build and maintain. |

The user chose **A**.

## 7. Design

### 7.1 Transport and endpoint

- MCP **Streamable HTTP**, **stateless** (no session ID; any instance can serve any request). `app.all("/mcp", …)`. Pin the MCP SDK version and record the protocol revisions it supports. Test against both a current client and one using the older initialize/session lifecycle (Claude Code, Claude.ai, MCP Inspector).
- Mounted in `src/app.ts` **before** the `/api/v1` router and with its own JSON parser, so it doesn't inherit the REST rate limiter or `requireAuth`.
- Discovery routes: `/.well-known/oauth-protected-resource/mcp` (RFC 9728) and `/.well-known/oauth-authorization-server`. Use Clerk's own handlers from `@clerk/mcp-tools`; don't hand-write or rewrite the metadata. The phase-0 acceptance test checks that issuer, endpoints, registration/CIMD support and the resource URL agree.
- **Origin and Host:** the MCP spec requires servers to validate `Origin`. If a request carries an `Origin` header that isn't in `MCP_ALLOWED_ORIGINS` (env, comma-separated; starts with the Claude.ai and ChatGPT web origins), reject it with 403. Requests without `Origin` (Claude Code, desktop apps, servers) pass to auth. CORS answers only allowlisted origins, with no cookies. The canonical resource URL always comes from `MCP_RESOURCE_URL`, never from `Host` or `X-Forwarded-*`.
- Env: `MCP_RESOURCE_URL` (e.g. `https://cortinho-backend.onrender.com/mcp`), `CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY` (needed by `@clerk/mcp-tools`), `MCP_ENABLED` (default false, kill switch), `MCP_ALLOWED_ORIGINS`, `MCP_ALLOWED_USERS` (optional list of user IDs; when set, only those users may use MCP — see §7.10). All in `env.ts` and `.env.example`.

### 7.2 Authentication

1. The user adds the server URL in their client.
2. The client hits `/mcp` without a token and gets `401` with `WWW-Authenticate` pointing at the protected-resource metadata.
3. The client discovers Clerk as the authorization server, registers itself (dynamic client registration), and sends the user to Clerk's OAuth consent screen. The user signs in with their normal Cortinho account and approves.
4. The client calls `/mcp` with `Authorization: Bearer <Clerk OAuth access token>`.
5. Middleware verifies the token with Clerk (signature, expiry, **audience = `MCP_RESOURCE_URL`**, accepts only `oauth_token`), then reads `sub` (Clerk user ID) and `client_id`. Clerk's MCP guide states its verifier checks that `aud` includes the resource URL and rejects tokens without an audience.

   **Phase 0 is a security acceptance test, not just "it connects".** Against our Clerk instance, prove each of these with a real token and a tampered or wrong one:
   - Correct issuer only.
   - RS256 signatures only, with the key fetched from Clerk's JWKS, including after key rotation.
   - Expired and not-yet-valid tokens rejected.
   - Audience must match `MCP_RESOURCE_URL`.
   - Only `oauth_token`; Clerk session JWTs rejected.
   - `sub` and `client_id` present.
   - Malformed tokens rejected.

   If audience binding fails, stop and come back to the user. Don't fall back to accepting any token from the instance.

   Clerk issues JWT access tokens by default, and **JWTs can't be revoked in Clerk**. Our grant check (§7.3) is therefore the revocation mechanism. Keep JWTs, since they need no network call per request, and rely on the grant check.
6. `sub` is resolved to the internal `dbUserId`, reusing the logic in `resolveDbUser` (move it into a shared helper rather than copying it).
7. Every tool handler gets an `McpContext { dbUserId, clerkUserId, clientId, clientName, grant, requestId }`. No tool takes a user ID as an argument.

Clerk setup (dashboard, manual):
- Enable OAuth applications.
- Enable **CIMD** (Client ID Metadata Documents): the client's ID is an HTTPS URL on its own domain, so its identity is verifiable.
- Keep **DCR** on for clients that don't support CIMD yet.
- Configure the consent screen.

**Client identity is untrusted unless proven.** `client_name` is whatever the client claimed. With CIMD the client ID's domain (e.g. `claude.ai`) is real; with DCR nothing is. The UI shows a verified domain only for CIMD clients. DCR clients get "Unverified app" plus their redirect-URI domain. No security decision ever uses the name.

### 7.3 Authorization: connection grants

Permissions live in **our database**, not in Clerk scopes. That way they work whatever custom-scope support Clerk has, the user can change them in Cortinho at any time, and revocation is instant without waiting for token expiry.

New table `mcp_grants`:

| column | notes |
|---|---|
| `id` serial PK | |
| `user_id` FK users, cascade, not null | |
| `client_id` varchar not null | Clerk OAuth client ID (an HTTPS URL for CIMD clients) |
| `client_name` varchar | **self-reported, untrusted**, display only |
| `client_verified_domain` varchar null | set only for CIMD clients |
| `permissions` text[] not null | CHECK: subset of `read`, `write`, `delete`, `lookups` |
| `status` varchar not null | CHECK: `active` or `revoked` |
| `revoked_at` timestamptz null | CHECK: set if and only if status is `revoked` |
| `created_at`, `updated_at`, `last_used_at` | `last_used_at` updated at most once a minute |
| unique (`user_id`, `client_id`) | |

Permissions:

| permission | allows |
|---|---|
| `read` | all list/get tools over the user's own data, stats |
| `write` | create/update tools, log price, add card log, mark notifications read |
| `delete` | soft-delete cards and sealed products, bulk delete |
| `lookups` | tools that call paid or limited external APIs: eBay prices, JustTCG, PSA, CGC |

Flow:
- First authenticated call from a new (`user_id`, `client_id`) pair creates a grant with the **default permissions `read`, `write`, `lookups`**. `delete` is off until the user turns it on in Cortinho. *(Decided by the user.)*
- Creating a grant sends the user a notification via `notify()` (bell + Web Push): "<client name> connected to your Cortinho account. Review its permissions." Its URL opens Settings → Connected apps. *(Decided by the user.)*
- **Revoke ("Disconnect") blocks the connection until the user allows it again in Cortinho.** *(Decided by the user 2026-12-11, after phase 0 showed that a client gets a fresh Clerk token silently, without any consent screen, so "reconnect on a new token" could not mean fresh consent.)* On revoke: `status = revoked`, `revoked_at = now`, `tokens_valid_after = now`.
  - While revoked, every `/mcp` call for that grant gets **`403`** with the message "This app was disconnected from your Cortinho account. To use it again, open Cortinho → Settings → Connected apps and choose Allow again." No `WWW-Authenticate` challenge, so clients don't loop on re-authentication. New tokens never reactivate the grant.
  - **Allow again** (Connected apps) sets `status = active`, `revoked_at = null`, keeps **the permissions the grant had** (never the defaults) and keeps `tokens_valid_after`, so tokens from before the revoke still get `401 invalid_token` and the client signs in again.
  - The block holds for CIMD clients (Claude, ChatGPT…): their `client_id` is a stable URL. A client that registers a new `client_id` (DCR reinstall) is a new connection: new grant, defaults, "connected" notification.
  - We don't call Clerk to revoke. JWT access tokens can't be revoked there, and the grant check already blocks them.
  - **Never** delete or disable the shared OAuth application.
- **The grant is read from the database on every call. No cache.** It's one indexed lookup on (`user_id`, `client_id`). Revocation and permission changes apply to every call that starts after the change commits.
- A call already running when the user revokes may finish. We accept that window: it's milliseconds, and a write still lands in the audit log and the card timeline. No row locks between revoke and writes.
- Redis may cache display-only data (client name, last used); never grant status or permissions.
- **Central tool registry.** Each tool registers once with a policy: `{ permissions: Permission[] (all required), destructive, auditLevel: "standard" | "write" }`. One wrapper enforces it for every tool: grant active → every listed permission present → rate limit → audit → handler. No handler checks permissions itself. Tools needing two permissions (`link_card_to_justtcg`: write + lookups) list both. MCP annotations (`readOnlyHint` etc.) are set from the same policy, but they're hints to the client, not security.
- Missing permission → a tool error (not a protocol error) saying which permission to enable and where: "Turn on 'Delete' for Claude in Cortinho → Settings → Connected apps". The model can relay that. Logged as `denied`.
- `tools/list` returns all tools regardless of grant, so the model knows what exists. Calls are what's enforced.

### 7.4 Tool catalogue (v1)

Conventions:
- Names are `snake_case`, verb first. Every tool has a one-paragraph description written for a model, a Zod input schema (reuse the service's exported schema where one exists), and MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`).
- Output is structured content (JSON) plus a short text summary. Money is returned in USD (stored currency) plus the user's preferred currency **code** (no conversion in the backend; the model can convert or say USD). *(Claude's call.)* Lists are paginated (`page`, `pageSize`, max 100) and return `total`.
- IDs are the numeric DB IDs. Cards/sealed with `deletedAt` set are invisible.
- Service-layer errors map to tool errors (`isError: true`) with a human-readable message. Only auth failures are HTTP errors.

| Area | Tool | Permission | Service function |
|---|---|---|---|
| Cards | `list_cards` (filters: status collection/wishlist/sold, category, search, graded, sort) | read | `listCards` |
| | `get_card` | read | `getCard` |
| | `create_card` (collection or wishlist) | write | `createCard` |
| | `update_card` (partial) | write | `updateCard` |
| | `bulk_update_cards` | write | `bulkUpdateCards` |
| | `delete_card` (soft) | delete | `softDeleteCard` |
| | `bulk_delete_cards` (soft, max 50) | delete | `bulkSoftDeleteCards` |
| | `set_card_visibility` (public profile) | write | existing visibility route logic, moved into the service |
| Wishlist | `set_target_price` (and clear) | write | `updateCard` (re-arms alert, as today) |
| Price history | `get_card_price_history` | read | `getPriceHistory` |
| | `log_card_price` | write | `logPrice` |
| Timeline | `get_card_timeline` | read | new |
| | `add_card_log` (free text, optional date) | write | new |
| Sealed | `list_sealed`, `get_sealed` | read | `listSealed`, `getSealed` |
| | `create_sealed`, `update_sealed` | write | `createSealed`, `updateSealed` |
| | `delete_sealed` (soft) | delete | `softDeleteSealed` |
| | `get_sealed_price_history` | read | `getSealedPriceHistory` |
| | `log_sealed_price` | write | existing route logic, moved into the service |
| Transactions | `list_transactions`, `get_transaction`, `get_transaction_summary` | read | `listTransactions`, `getTransaction`, `getTransactionSummary` |
| | `create_transaction` (buy/sell/trade; optional `markCardSold`, default false, to match the web app), `update_transaction` | write | `createTransaction`, `updateTransaction` |
| | ~~`delete_transaction`~~ **not exposed over MCP.** Transactions are hard-deleted today and feed P/L. Deleting stays a web-app action until transactions get a void/soft-delete model (a separate change). | — | — |
| Stats | `get_dashboard_stats`, `get_collection_summary`, `get_portfolio_timeline` | read | `statsService` |
| Profile | `get_profile` | read | profile route logic |
| | `update_profile` (display name, username, currency, bio/public toggle — same fields as PATCH /profile) | write | profile route logic |
| Notifications | `list_notifications` | read | `listNotifications` |
| | `mark_notifications_read` | write | `markRead` |
| Lookups | `lookup_market_price` (eBay median, by grade) | lookups | `lookupPrices` |
| | `search_justtcg`, `get_justtcg_price` | lookups | `justTcgService` |
| | `link_card_to_justtcg` | write + lookups | `updateCard` with `justtcgCardId` (no dedicated link route exists) |
| | `lookup_psa_cert`, `lookup_cgc_cert` | lookups | `psaService.lookupCert`, `cgcService.lookupCert` |

Where a route holds logic that isn't in a service yet (visibility, sealed price log, profile, JustTCG link), move it into the service first so REST and MCP share one implementation.

After every write, invalidate the same cache keys the REST route invalidates. Put invalidation inside the service if it currently sits in the route.

**Bulk tools are partial, never silent.** `bulkUpdateCards` and `bulkSoftDeleteCards` already run one `UPDATE … WHERE id IN (…) AND user_id = …`, so it's atomic over the cards the user owns. The tool returns `{ requested, succeeded, results: [{ id, ok, error?: "not_found" }] }`. IDs that weren't updated (not owned, already deleted, nonexistent) come back as `not_found`. It never says whether an ID belongs to someone else.

**Duplicate guard on creates.** MCP clients don't send idempotency keys, and a key the model invents isn't reliable, so we don't add an idempotency table in v1. Instead, `create_transaction`, `create_card`, `create_sealed`, `log_card_price` and `log_sealed_price` check for an identical record from the same connection in the last 2 minutes. For transactions that means same card, type, price and date; for cards, same name, set, number and grade; and so on. If one exists, the tool returns it with `duplicateOf: <id>` instead of creating another. The model can pass `allowDuplicate: true` when the user really means two. *(Claude's call; see §8.)*

**Input bounds:** text fields keep the service schema limits; `add_card_log.note` max 2,000 chars; `add_card_log.occurredAt` must be between the card's `created_at` minus 50 years and now (no future dates). `update_profile` only accepts the fields the REST PATCH schema allows.

### 7.5 Card timeline (`card_events`)

New table:

| column | notes |
|---|---|
| `id` serial PK | |
| (`card_id`, `user_id`) | **composite FK → `cards(id, user_id)`**, cascade (add a unique (`id`, `user_id`) on `cards`). An event can never point at another user's card. |
| `type` varchar(24) | CHECK: `created`, `updated`, `status_changed`, `price_logged`, `graded`, `transaction`, `visibility_changed`, `deleted`, `restored`, `note` |
| `source` varchar(16) | CHECK: `web`, `mcp`, `import`, `system` |
| `client_name` varchar null | MCP client name when `source = mcp` |
| `changes` jsonb null | `{ field: { from, to } }` for updates; only changed fields |
| `note` text null | free text for `note`, optional for others |
| `occurred_at` timestamptz | defaults to now; `add_card_log` may set a past date |
| `created_at` timestamptz | |
| index (`card_id`, `occurred_at desc`), index (`user_id`, `created_at`) | |

Rules:
- Events are written **in the service layer**, inside the same DB transaction as the change, so every path (REST, MCP, import, jobs) records them. `tidyService` and `alertService` currently write to `cards` directly; route them through `cardService` (or add event writes there). `alertService` only touches `targetAlertedAt`, which is excluded, so it can stay as is. Services take an optional `actor: { source, clientName? }` argument; REST passes `web`, MCP passes `mcp` plus the client name, import passes `import`, jobs pass `system`.
- **Before building:** list every write to `cards` in the codebase (`grep` for `update(cards)` / `insert(cards)` / `delete(cards)`). Known direct writes outside `cardService` today: `tidyService.ts:36`, `alertService.ts:30`. Each write path gets an integration test proving it writes its event.
- `updated` events store only changed fields from an **explicit allowlist** of user-facing card fields (name, set, number, year, player, team, parallel, grade fields, condition, prices, status, purchase date, notes, image URLs, JustTCG link). Never serialise whole rows. `changes` is capped at 8 kB. Excluded: `updatedAt`, `targetAlertedAt`, `deletedAt` (that one has its own `deleted` event). The hourly `ebay_auto` price snapshot does **not** create events (it would flood the timeline).
- Events are append-only. No update or delete tool.
- No backfill for existing cards. Their timeline starts at deployment. A one-off `created` event could be synthesised from `created_at` at read time.
- Frontend: a "History" section on `app/dashboard/collection/[id]/page.tsx` listing events newest first, with source (web / Claude / import) and a field "add a note". REST endpoints: `GET /api/v1/cards/:id/events`, `POST /api/v1/cards/:id/events` (note only). Every timeline query filters by both `card_id` **and** `user_id`.

### 7.6 Audit trail (`mcp_audit_log`)

Separate from the timeline: it is a security record of every MCP call, including reads and denied calls. Users don't browse it in v1.

| column | notes |
|---|---|
| `id` bigserial PK | |
| `user_id`, `grant_id`, `client_id` | |
| `tool` varchar | |
| `permissions_required` text[] | |
| `outcome` varchar(16) | CHECK: `started`, `ok`, `tool_error`, `denied`, `rate_limited`, `error` |
| `error_code` varchar null | machine-readable class |
| `target_ids` jsonb null | IDs touched, e.g. `{ cardId: 12 }` |
| `duration_ms` int null | |
| `request_id` varchar | links to pino logs |
| `created_at` | index (`user_id`, `created_at`), index (`created_at`) for cleanup |

- **Write tools (anything needing `write` or `delete`):** the audit row is inserted with `outcome = started` and **committed before the handler runs**, then updated with the outcome. If the process dies mid-call, the attempt is still on record. That's the "every write is audited" guarantee.
- **Read and lookup tools:** inserted after the call, best effort. This is operational telemetry, not a guarantee. The doc and any UI say so.
- Never stored: arguments in full, tokens, the `Authorization` header, card contents. Only IDs touched.
- The app only inserts, or updates its own `started` rows; no other updates or deletes except the retention job. A separate locked-down DB role for this is out of scope (Supabase single role today).
- Retention: 90 days, deleted by a daily job **in batches of 5,000** until done, logging failures to Sentry.
- Also logged via pino with `requestId`. Tool exceptions go to Sentry.

### 7.7 Rate limits and abuse

Layers, all on the existing Redis-backed limiter infrastructure (`middleware/rateLimit.ts`), with an in-process fallback when Redis is unset:

| Limit | Value | Why |
|---|---|---|
| Per connection (user + client) | 60 calls/min | one connection can't flood |
| Per user, across all connections | 120 calls/min | five clients don't get 5× |
| Per user, concurrent MCP calls | 4 | no parallel storms |
| Whole MCP endpoint, concurrent calls | 20 (in-process semaphore) | MCP can't starve the web API of DB connections |
| Lookups | the existing per-user eBay/JustTCG/PSA/CGC limiters, shared with the web app | MCP can't exceed what the web allows |

- The external APIs already have provider-side daily caps (JustTCG 100/day, parse.bot billing). A per-provider daily budget across all users is a follow-up, not v1. *(Claude's call.)*
- Check that every external call in the lookup services has a timeout; add one where missing. The MCP wrapper adds a 30 s overall tool timeout and passes the request's abort signal through where services accept one.
- Bulk tools cap at 50 items. List `pageSize` caps at 100.
- Over the limit → tool error that says when to retry. Logged as `rate_limited` in the audit.
- Request body limit on `/mcp`: 256 kB.

### 7.8 Connected apps (frontend)

On `app/dashboard/settings/page.tsx`, new section "Connected apps":
- How to connect: the server URL with a copy button, plus short steps for Claude (Settings → Connectors → Add custom connector), Claude Code (`claude mcp add --transport http cortinho <url>`) and "any MCP client".
- A list of the user's grants: verified domain (CIMD) or "Unverified app · <redirect domain>" (DCR), the self-reported name in quotes, connected date, last used, permission toggles (Read always on, Write, Delete, Lookups) with a one-line explanation each, and Revoke (with confirm). Revoked connections stay listed as "Signed out".
- REST endpoints: `GET /api/v1/mcp/grants`, `PATCH /api/v1/mcp/grants/:id` (permissions), `DELETE /api/v1/mcp/grants/:id` (revoke). These are standard Clerk-session-authenticated REST routes.
- Styling per Holo app layer.

### 7.9 Testing

- Unit (node:test, `tests/*.test.ts`): permission check per tool; grant creation, defaults, revocation; `card_events` diffing (only changed fields, noisy fields excluded); no tool input schema has a user-ID field (a test that walks the registry).
- Integration: start the app with a stubbed token verifier, connect with the MCP SDK client over Streamable HTTP, and exercise create → update → log → timeline → delete for one user.
- **Isolation matrix (required, one test per row, all must deny or return `not_found`).** User B, with full permissions, against user A's data:
  - Cards: get, update, delete, bulk update, bulk delete, set visibility, set target price, log price, price history, timeline, add log, JustTCG link.
  - Sealed: get, update, delete, log price, price history.
  - Transactions: get, update, and create against A's card ID.
  - Notifications: mark A's notifications read.
- **Grant matrix (also required):**
  - Revoked grant calls a read tool → 403 (no challenge).
  - Revoked grant calls a write tool → 403 (no challenge).
  - A fresh token (issued after `revoked_at`) on a revoked grant → still 403; the grant stays revoked.
  - After Allow again: token issued before `revoked_at` → 401; fresh token → works with the earlier permissions (no widening).
  - Read-only grant calls a write tool → denied.
  - Grant without `lookups` calls a lookup → denied.
  - `link_card_to_justtcg` with only `write` → denied.
  - Client A's token can't act under client B's grant.
  - Disallowed `Origin` → 403.
  - Token for another audience → 401.
  - Clerk session JWT → 401.
- Audit: a write tool leaves a `started` row before the handler runs (test with a handler that throws).
- Duplicate guard: the same `create_transaction` twice within 2 minutes returns `duplicateOf`; with `allowDuplicate` it creates two.
- Manual: MCP Inspector against local; Claude Code via `claude mcp add --transport http`; Claude.ai custom connector against a deployed staging/preview backend.

### 7.10 Rollout

Build in phases. Each phase has an exit test that must pass before the next starts.

| Phase | Scope | Exit test |
|---|---|---|
| 0 | Clerk OAuth + MCP spike | §7.2 acceptance list passes against our instance |
| 1 | Grants, registry wrapper, Origin check, rate limits, audit | grant matrix (§7.9) passes |
| 2 | Read tools | isolation matrix for reads passes |
| 3 | Card timeline (REST + UI + service events) | every card write path writes its event |
| 4 | Write tools + duplicate guard | isolation matrix for writes passes |
| 5 | Delete (soft) and bulk tools | bulk result contract + isolation |
| 6 | Lookup tools | per-user and per-connection limits hold |
| 7 | Connected apps UI + notifications | revoke from UI blocks the next call |

- Migrations: 0007 (`card_events` + unique (`id`, `user_id`) on `cards`), 0008 (`mcp_grants`, `mcp_audit_log`).
- **Production:** `MCP_ENABLED=false` in production by default. Turning it on requires `MCP_ALLOWED_USERS` (restricts access to those accounts) or `MCP_PUBLIC=true` (open to every user; startup fails otherwise). Users outside an allowlist get a 403 tool-free response saying MCP isn't available yet. Decided by the user 2026-12-11: MCP opens to all users on the Clerk development instance (fewer than 50 users expected); production opens it with MCP_PUBLIC=true. Moving to a production Clerk instance later forces every user to reconnect.
- **Out of scope (decided by the user):** moving to a production Clerk instance. Decided by the user 2026-12-11: MCP opens to all users on the Clerk development instance (fewer than 50 users expected); production opens it with MCP_PUBLIC=true. Moving to a production Clerk instance later forces every user to reconnect. That move is its own project: user ID remapping, OAuth app and CIMD/DCR setup on the new instance, redirect URLs, forcing everyone to reconnect, rollback.
- Before enabling destructive tools for anyone but the owner: an independent security review of the implemented auth and grant code.
- Update `CLAUDE.md` (MCP section) and `.env.example`.

## 8. Decisions made by Claude (please check)

- Grants in our DB rather than Clerk scopes (§7.3), checked on every call with no cache.
- Revoke = block until the user chooses Allow again; that restores the permissions the grant had, never the defaults (§7.3). *(Changed after external review, then by the user after phase 0.)*
- No Clerk-side token revocation: JWTs can't be revoked there; the grant check is the authority.
- `delete_transaction` dropped from MCP until transactions get a void model (§7.4). *(Changed after external review.)*
- Duplicate guard on creates instead of an idempotency-key table (§7.4). *(Pushed back on the review: clients don't send keys.)*
- Write-tool audit rows committed before the handler runs; read audit is best effort (§7.6). *(Changed after external review.)*
- Rate limits: per connection, per user, per-user concurrency, global MCP concurrency; per-provider global budget deferred (§7.7).
- In-flight calls at revoke time may finish; no row locks (§7.3). *(Pushed back on the review.)*
- Production: MCP open to all users on the Clerk development instance via `MCP_PUBLIC=true` (decided 2026-12-11, §7.10); `MCP_ALLOWED_USERS` still restricts when set. *(Changed after external review.)*
- Money: USD plus the user's currency code, no backend conversion (§7.4).
- `create_transaction` has optional `markCardSold`, default false, matching the web app (§7.4).
- If Clerk tokens don't carry our audience, stop and ask; no weaker fallback (§7.2).
- `tools/list` shows all tools; enforcement is at call time.
- Timeline excludes automatic hourly price snapshots, and has no backfill.
- Audit stores IDs, not arguments; 90-day retention.
- 60 calls/min per connection.
- `MCP_ENABLED` kill switch, off by default.

## 9. Left to the builder

- Exact MCP SDK package/version, as long as it's compatible with `@clerk/mcp-tools` for Express and supports stateless Streamable HTTP.
- File layout under `src/mcp/` (suggested: `server.ts`, `auth.ts`, `grants.ts`, `audit.ts`, `tools/<area>.ts`, `registry.ts`).
- Wording of tool descriptions and text summaries.
- How the `actor` argument is threaded through service functions.
- Copy and layout of the Connected apps and History UI, within Holo.

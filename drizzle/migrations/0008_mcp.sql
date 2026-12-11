-- MCP server: per-connection grants (permissions live here, checked on every call) and the audit trail.
CREATE TABLE IF NOT EXISTS "mcp_grants" (
  "id"                      serial PRIMARY KEY,
  "user_id"                 integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "client_id"               varchar NOT NULL,
  "client_name"             varchar,
  "client_verified_domain"  varchar,
  "client_redirect_domain"  varchar(255),
  "permissions"             text[] NOT NULL,
  "status"                  varchar NOT NULL,
  "revoked_at"              timestamp with time zone,
  "tokens_valid_after"      timestamp with time zone,
  "created_at"              timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at"              timestamp with time zone NOT NULL DEFAULT now(),
  "last_used_at"            timestamp with time zone,
  CONSTRAINT "mcp_grants_user_client_key" UNIQUE ("user_id", "client_id")
);

-- Tokens issued at or before this are never valid again, even after a reconnect (set on revoke, never cleared).
ALTER TABLE "mcp_grants" ADD COLUMN IF NOT EXISTS "tokens_valid_after" timestamp with time zone;

DO $$ BEGIN
  ALTER TABLE "mcp_grants" ADD CONSTRAINT "mcp_grants_permissions_check" CHECK ("permissions" <@ ARRAY['read','write','delete','lookups']);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "mcp_grants" ADD CONSTRAINT "mcp_grants_status_check" CHECK ("status" in ('active','revoked'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "mcp_grants" ADD CONSTRAINT "mcp_grants_revoked_check" CHECK (("status" = 'revoked') = ("revoked_at" is not null));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "mcp_audit_log" (
  "id"                   bigserial PRIMARY KEY,
  "user_id"              integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "grant_id"             integer REFERENCES "mcp_grants"("id") ON DELETE SET NULL,
  "client_id"            varchar NOT NULL,
  "tool"                 varchar NOT NULL,
  "permissions_required" text[] NOT NULL,
  "outcome"              varchar(16) NOT NULL,
  "error_code"           varchar,
  "target_ids"           jsonb,
  "duration_ms"          integer,
  "request_id"           varchar NOT NULL,
  "created_at"           timestamp with time zone NOT NULL DEFAULT now()
);

DO $$ BEGIN
  ALTER TABLE "mcp_audit_log" ADD CONSTRAINT "mcp_audit_outcome_check" CHECK ("outcome" in ('started','ok','tool_error','denied','rate_limited','error'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "idx_mcp_audit_user_created" ON "mcp_audit_log" ("user_id", "created_at");
CREATE INDEX IF NOT EXISTS "idx_mcp_audit_created" ON "mcp_audit_log" ("created_at");

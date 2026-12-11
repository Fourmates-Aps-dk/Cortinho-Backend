-- Per-card timeline. Written by the service layer in the same transaction as the change.
-- Composite FK (card_id, user_id) -> cards(id, user_id): an event can never point at another user's card.
DO $$ BEGIN
  ALTER TABLE "cards" ADD CONSTRAINT "cards_id_user_id_key" UNIQUE ("id", "user_id");
EXCEPTION WHEN duplicate_object OR duplicate_table THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "card_events" (
  "id"          serial PRIMARY KEY,
  "card_id"     integer NOT NULL,
  "user_id"     integer NOT NULL,
  "type"        varchar(24) NOT NULL,
  "source"      varchar(16) NOT NULL,
  "client_name" varchar,
  "changes"     jsonb,
  "note"        text,
  "occurred_at" timestamp with time zone NOT NULL DEFAULT now(),
  "created_at"  timestamp with time zone NOT NULL DEFAULT now()
);

DO $$ BEGIN
  ALTER TABLE "card_events" ADD CONSTRAINT "card_events_card_user_fk"
    FOREIGN KEY ("card_id", "user_id") REFERENCES "cards"("id", "user_id") ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "card_events" ADD CONSTRAINT "card_events_type_check" CHECK ("type" in ('created','updated','status_changed','price_logged','graded','transaction','visibility_changed','deleted','restored','note'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "card_events" ADD CONSTRAINT "card_events_source_check" CHECK ("source" in ('web','mcp','import','system'));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "card_events" ADD CONSTRAINT "card_events_changes_size_check" CHECK (octet_length("changes"::text) <= 8192);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "card_events" ADD CONSTRAINT "card_events_note_len_check" CHECK (char_length("note") <= 2000);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "idx_card_events_card_occurred" ON "card_events" ("card_id", "occurred_at" DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS "idx_card_events_user_created" ON "card_events" ("user_id", "created_at");

-- Link a card to its JustTCG card (v2 card id) for licensed TCG pricing
ALTER TABLE "cards" ADD COLUMN IF NOT EXISTS "justtcg_card_id" varchar(64);

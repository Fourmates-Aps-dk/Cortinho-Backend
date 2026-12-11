import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "../../../db.js";
import { priceHistory } from "../../../drizzle/schema.js";
import {
  bulkSoftDeleteCards, bulkUpdateCards, createCard, createCardSchema, getCard, getPriceHistory, listCards, listCardsSchema, logPrice,
  softDeleteCard, updateCard, updateCardSchema,
} from "../../services/cardService.js";
import { dupSummary, findRecentDuplicate, nullEq } from "../duplicates.js";
import { currencyOf, defineTool, mcpActor, ok, toOutput, toolError } from "../registry.js";

const READ = { permissions: ["read" as const], destructive: false };
const WRITE = { permissions: ["write" as const], destructive: false };
const DELETE = { permissions: ["delete" as const], destructive: true, idempotent: true };
const SET = { ...WRITE, idempotent: true }; // same call again leaves the same state
const IN_HISTORY = "The change shows in the card's history.";
const MONEY_NOTE = "Money is in USD as numbers; currency.display is the user's preferred display currency (no conversion applied).";
const CARD_MONEY = ["purchasePrice", "currentValue", "targetPrice", "marketPrice"];

export const notFound = (entity: string, id: number) => toolError(`${entity} ${id} not found.`, "not_found");

const cardView = (ctx: Parameters<typeof currencyOf>[0], card: Record<string, any>) => ({ card: toOutput(card, CARD_MONEY), currency: currencyOf(ctx) });

const cardId = z.number().int().positive();
const bulkIds = z.array(cardId).min(1).max(50);
const bulkPatch = updateCardSchema.pick({ status: true, isPublic: true })
  .refine((p) => p.status !== undefined || p.isPublic !== undefined, "patch needs status or isPublic");

/** Per-item results in input order (ids deduplicated first); foreign, missing and deleted ids look identical. */
function bulkResult(ids: number[], okIds: number[], summary: (n: number, total: number) => string) {
  const done = new Set(okIds);
  const results = ids.map((id) => (done.has(id) ? { id, ok: true as const } : { id, ok: false as const, error: "not_found" }));
  return ok(
    { requested: ids.length, succeeded: okIds.length, results, targetIds: { cardIds: ids.filter((id) => done.has(id)) } },
    summary(okIds.length, ids.length),
  );
}

export const cardTools = [
  defineTool({
    name: "list_cards",
    description: `List the user's cards (collection, wishlist, sold...), newest first by default. Filter by status, category or a text search (name, set, player, number) or graded (true = graded slabs, false = raw); paginated (pageSize max 100). Returns { items, total, page, pageSize, currency }. ${MONEY_NOTE}`,
    input: listCardsSchema.extend({ graded: z.boolean().optional() }), // the service also takes "true"/"false" strings for REST query strings
    policy: READ,
    run: async (ctx, args) => {
      const r = await listCards(ctx.dbUserId, args);
      const items = r.items.map((c) => toOutput(c, CARD_MONEY));
      return ok(
        { items, total: r.total, page: r.page, pageSize: r.pageSize, currency: currencyOf(ctx) },
        `${items.length} of ${r.total} cards (page ${r.page}).`,
      );
    },
  }),
  defineTool({
    name: "get_card",
    description: `Get one card by id with all its details (grade, purchase price, current value, notes...). ${MONEY_NOTE}`,
    input: z.object({ cardId: z.number().int().positive() }),
    policy: READ,
    run: async (ctx, { cardId }) => {
      const card = await getCard(ctx.dbUserId, cardId);
      if (!card) return notFound("Card", cardId);
      return ok({ card: toOutput(card, CARD_MONEY), currency: currencyOf(ctx) }, `Card ${cardId}: ${card.name}.`);
    },
  }),
  defineTool({
    name: "get_card_price_history",
    description: `Get the logged value history of one card, newest first (manual updates, imports, daily eBay snapshots). Returns { cardId, items: [{ value, source, note, recordedAt }], currency }. ${MONEY_NOTE}`,
    input: z.object({ cardId: z.number().int().positive() }),
    policy: READ,
    run: async (ctx, { cardId }) => {
      const rows = await getPriceHistory(ctx.dbUserId, cardId);
      if (!rows) return notFound("Card", cardId);
      return ok(
        { cardId, items: rows.map((r) => toOutput(r, ["value"])), currency: currencyOf(ctx) },
        `${rows.length} price points for card ${cardId}.`,
      );
    },
  }),
  defineTool({
    name: "create_card",
    description: `Add a new card to the user's collection (or wishlist etc. via status). A near-identical card (same name, set, number and grade) created in the last 2 minutes is returned instead, with duplicateOf set; pass allowDuplicate to create another anyway. ${MONEY_NOTE} ${IN_HISTORY}`,
    input: createCardSchema.extend({ allowDuplicate: z.boolean().optional() }),
    policy: WRITE,
    serializeKey: (ctx) => `${ctx.grant.id}:create_card`,
    run: async (ctx, { allowDuplicate, ...input }) => {
      if (!allowDuplicate) {
        const dup = await findRecentDuplicate(ctx, "create_card", async (t) => {
          if (typeof t.cardId !== "number") return null;
          const c = await getCard(ctx.dbUserId, t.cardId); // soft-deleted cards come back undefined
          const same = c && c.name === input.name && nullEq(c.setName, input.setName) && nullEq(c.cardNumber, input.cardNumber)
            && nullEq(c.gradeCompanyId, input.gradeCompanyId)
            && nullEq(c.gradeValue == null ? null : Number(c.gradeValue), input.gradeValue);
          return same ? c.id : null;
        });
        if (dup) {
          const card = (await getCard(ctx.dbUserId, dup.id))!;
          return ok(
            { ...cardView(ctx, card), duplicateOf: dup.id, targetIds: { cardId: dup.id } },
            dupSummary("create", "card", dup.at),
          );
        }
      }
      const card = await createCard(ctx.dbUserId, input, mcpActor(ctx));
      return ok({ ...cardView(ctx, card), targetIds: { cardId: card.id } }, `Created card ${card.id}: ${card.name}.`);
    },
  }),
  defineTool({
    name: "update_card",
    description: `Change fields of one card (only the fields you pass; e.g. name, status, grade, notes, currentValue). ${MONEY_NOTE} ${IN_HISTORY}`,
    input: updateCardSchema.extend({ cardId }),
    policy: SET,
    run: async (ctx, { cardId, ...patch }) => {
      const card = await updateCard(ctx.dbUserId, cardId, patch, mcpActor(ctx));
      if (!card) return notFound("Card", cardId);
      return ok({ ...cardView(ctx, card), targetIds: { cardId } }, `Updated card ${cardId}.`);
    },
  }),
  defineTool({
    name: "set_card_visibility",
    description: `Show or hide one card on the user's public profile (isPublic true/false). ${IN_HISTORY}`,
    input: z.object({ cardId, isPublic: z.boolean() }),
    policy: SET,
    run: async (ctx, { cardId, isPublic }) => {
      const card = await updateCard(ctx.dbUserId, cardId, { isPublic }, mcpActor(ctx));
      if (!card) return notFound("Card", cardId);
      return ok({ ...cardView(ctx, card), targetIds: { cardId } }, `Card ${cardId} is now ${isPublic ? "public" : "private"}.`);
    },
  }),
  defineTool({
    name: "set_target_price",
    description: `Set the wishlist alert target price of one card, or null to clear it. ${MONEY_NOTE} ${IN_HISTORY}`,
    input: z.object({ cardId, targetPrice: z.number().min(0).nullable() }),
    policy: SET,
    run: async (ctx, { cardId, targetPrice }) => {
      const card = await updateCard(ctx.dbUserId, cardId, { targetPrice }, mcpActor(ctx));
      if (!card) return notFound("Card", cardId);
      return ok({ ...cardView(ctx, card), targetIds: { cardId } }, targetPrice == null ? `Cleared the target price of card ${cardId}.` : `Target price of card ${cardId} set.`);
    },
  }),
  defineTool({
    name: "log_card_price",
    description: `Record a manual market price for one card; it also becomes the card's current value. The same price for the same card in the last 2 minutes returns the existing entry with duplicateOf set; pass allowDuplicate to log it again. ${MONEY_NOTE} ${IN_HISTORY}`,
    input: z.object({ cardId, value: z.number().positive(), note: z.string().max(256).optional(), allowDuplicate: z.boolean().optional() }),
    policy: WRITE,
    serializeKey: (ctx) => `${ctx.grant.id}:log_card_price`,
    run: async (ctx, { cardId, value: raw, note, allowDuplicate }) => {
      const value = Math.round(raw * 100) / 100; // numeric(12,2); compare and store the same value
      if (value < 0.01) return toolError("value must be at least 0.01.", "invalid_args");
      if (!(await getCard(ctx.dbUserId, cardId))) return notFound("Card", cardId);
      if (!allowDuplicate) {
        const dup = await findRecentDuplicate(ctx, "log_card_price", async (t) => {
          if (t.cardId !== cardId || typeof t.priceHistoryId !== "number") return null;
          const [p] = await db.select().from(priceHistory).where(and(eq(priceHistory.id, t.priceHistoryId), eq(priceHistory.cardId, cardId)));
          return p && Number(p.value) === value ? p.id : null;
        });
        if (dup) {
          const [price] = await db.select().from(priceHistory).where(eq(priceHistory.id, dup.id));
          return ok(
            { price: toOutput(price, ["value"]), currency: currencyOf(ctx), duplicateOf: dup.id, targetIds: { cardId, priceHistoryId: dup.id } },
            dupSummary("log", "price", dup.at),
          );
        }
      }
      const price = await logPrice(ctx.dbUserId, cardId, value, "manual", note, mcpActor(ctx));
      if (!price) return notFound("Card", cardId);
      return ok(
        { price: toOutput(price, ["value"]), currency: currencyOf(ctx), targetIds: { cardId, priceHistoryId: price.id } },
        `Logged price for card ${cardId}.`,
      );
    },
  }),
  defineTool({
    name: "delete_card",
    description: `Soft-delete one card: it moves to the bin and disappears from lists, and the card's history records it. ${IN_HISTORY}`,
    input: z.object({ cardId }),
    policy: DELETE,
    run: async (ctx, { cardId }) => {
      if (!(await softDeleteCard(ctx.dbUserId, cardId, mcpActor(ctx)))) return notFound("Card", cardId);
      return ok({ cardId, deleted: true, targetIds: { cardId } }, `Moved card ${cardId} to the bin.`);
    },
  }),
  defineTool({
    name: "bulk_update_cards",
    description: `Set status and/or isPublic on up to 50 cards at once. Returns { requested, succeeded, results: [{ id, ok } | { id, ok: false, error: "not_found" }] } in input order; each changed card gets a history entry.`,
    input: z.object({ cardIds: bulkIds, patch: bulkPatch }),
    policy: SET,
    run: async (ctx, { cardIds, patch }) => {
      const ids = [...new Set(cardIds)];
      return bulkResult(ids, await bulkUpdateCards(ctx.dbUserId, ids, patch, mcpActor(ctx)), (n, t) => `Updated ${n} of ${t} cards.`);
    },
  }),
  defineTool({
    name: "bulk_delete_cards",
    description: `Soft-delete up to 50 cards at once: they move to the bin and each card's history records it. Returns { requested, succeeded, results: [{ id, ok } | { id, ok: false, error: "not_found" }] } in input order.`,
    input: z.object({ cardIds: bulkIds }),
    policy: DELETE,
    run: async (ctx, { cardIds }) => {
      const ids = [...new Set(cardIds)];
      return bulkResult(ids, await bulkSoftDeleteCards(ctx.dbUserId, ids, mcpActor(ctx)), (n, t) => `Moved ${n} of ${t} cards to the bin.`);
    },
  }),
];

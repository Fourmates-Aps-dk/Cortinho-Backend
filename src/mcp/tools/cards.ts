import { z } from "zod";
import { getCard, getPriceHistory, listCards, listCardsSchema } from "../../services/cardService.js";
import { currencyOf, defineTool, ok, toOutput, toolError } from "../registry.js";

const READ = { permissions: ["read" as const], destructive: false };
const MONEY_NOTE = "Money is in USD as numbers; currency.display is the user's preferred display currency (no conversion applied).";
const CARD_MONEY = ["purchasePrice", "currentValue", "targetPrice", "marketPrice"];

export const notFound = (entity: string, id: number) => toolError(`${entity} ${id} not found.`, "not_found");

export const cardTools = [
  defineTool({
    name: "list_cards",
    description: `List the user's cards (collection, wishlist, sold...), newest first by default. Filter by status, category or a text search (name, set, player, number); paginated (pageSize max 100). Returns { items, total, page, pageSize, currency }. ${MONEY_NOTE}`,
    input: listCardsSchema,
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
];

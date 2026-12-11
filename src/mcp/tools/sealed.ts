import { z } from "zod";
import { getSealed, getSealedPriceHistory, listSealed, listSealedSchema } from "../../services/sealedService.js";
import { currencyOf, defineTool, ok, toOutput } from "../registry.js";
import { notFound } from "./cards.js";

const READ = { permissions: ["read" as const], destructive: false };
const MONEY_NOTE = "Money is in USD as numbers; currency.display is the user's preferred display currency (no conversion applied).";
const SEALED_MONEY = ["purchasePrice", "currentValue"];

export const sealedTools = [
  defineTool({
    name: "list_sealed",
    description: `List the user's sealed products (boxes, packs, ETBs), newest first. Filter by status or category; paginated (pageSize max 100). Returns { items, total, page, pageSize, currency }. ${MONEY_NOTE}`,
    input: listSealedSchema,
    policy: READ,
    run: async (ctx, args) => {
      const r = await listSealed(ctx.dbUserId, args);
      const items = r.items.map((p) => toOutput(p, SEALED_MONEY));
      return ok(
        { items, total: r.total, page: r.page, pageSize: r.pageSize, currency: currencyOf(ctx) },
        `${items.length} of ${r.total} sealed products (page ${r.page}).`,
      );
    },
  }),
  defineTool({
    name: "get_sealed",
    description: `Get one sealed product by id. ${MONEY_NOTE}`,
    input: z.object({ sealedId: z.number().int().positive() }),
    policy: READ,
    run: async (ctx, { sealedId }) => {
      const p = await getSealed(ctx.dbUserId, sealedId);
      if (!p) return notFound("Sealed product", sealedId);
      return ok({ sealed: toOutput(p, SEALED_MONEY), currency: currencyOf(ctx) }, `Sealed product ${sealedId}: ${p.name}.`);
    },
  }),
  defineTool({
    name: "get_sealed_price_history",
    description: `Get the logged value history of one sealed product, newest first. Returns { sealedId, items: [{ value, source, note, recordedAt }], currency }. ${MONEY_NOTE}`,
    input: z.object({ sealedId: z.number().int().positive() }),
    policy: READ,
    run: async (ctx, { sealedId }) => {
      const rows = await getSealedPriceHistory(ctx.dbUserId, sealedId);
      if (!rows) return notFound("Sealed product", sealedId);
      return ok(
        { sealedId, items: rows.map((r) => toOutput(r, ["value"])), currency: currencyOf(ctx) },
        `${rows.length} price points for sealed product ${sealedId}.`,
      );
    },
  }),
];

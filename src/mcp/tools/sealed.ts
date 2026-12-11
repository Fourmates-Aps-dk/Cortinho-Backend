import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "../../../db.js";
import { sealedPriceHistory } from "../../../drizzle/schema.js";
import {
  createSealed, createSealedSchema, getSealed, getSealedPriceHistory, listSealed, listSealedSchema, logSealedPrice, softDeleteSealed, updateSealed, updateSealedSchema,
} from "../../services/sealedService.js";
import { dupSummary, findRecentDuplicate, nullEq } from "../duplicates.js";
import { currencyOf, defineTool, ok, toOutput, toolError } from "../registry.js";
import { notFound } from "./cards.js";

const READ = { permissions: ["read" as const], destructive: false };
const WRITE = { permissions: ["write" as const], destructive: false };
const SET = { ...WRITE, idempotent: true };
const MONEY_NOTE = "Money is in USD as numbers; currency.display is the user's preferred display currency (no conversion applied).";
const SEALED_MONEY = ["purchasePrice", "currentValue"];
const sealedId = z.number().int().positive();
const sealedView = (ctx: Parameters<typeof currencyOf>[0], row: Record<string, any>) => ({ sealed: toOutput(row, SEALED_MONEY), currency: currencyOf(ctx) });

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
  defineTool({
    name: "create_sealed",
    description: `Add a sealed product (box, pack, ETB...) to the user's collection. The same name, set and product type created in the last 2 minutes is returned instead, with duplicateOf set; pass allowDuplicate to create another anyway. ${MONEY_NOTE}`,
    input: createSealedSchema.extend({ allowDuplicate: z.boolean().optional() }),
    policy: WRITE,
    serializeKey: (ctx) => `${ctx.grant.id}:create_sealed`,
    run: async (ctx, { allowDuplicate, ...input }) => {
      if (!allowDuplicate) {
        const dup = await findRecentDuplicate(ctx, "create_sealed", async (t) => {
          if (typeof t.sealedId !== "number") return null;
          const p = await getSealed(ctx.dbUserId, t.sealedId); // soft-deleted comes back undefined
          return p && p.name === input.name && nullEq(p.setName, input.setName) && nullEq(p.productType, input.productType) ? p.id : null;
        });
        if (dup) {
          const p = (await getSealed(ctx.dbUserId, dup.id))!;
          return ok({ ...sealedView(ctx, p), duplicateOf: dup.id, targetIds: { sealedId: dup.id } }, dupSummary("create", "sealed product", dup.at));
        }
      }
      const p = await createSealed(ctx.dbUserId, input);
      return ok({ ...sealedView(ctx, p), targetIds: { sealedId: p.id } }, `Created sealed product ${p.id}: ${p.name}.`);
    },
  }),
  defineTool({
    name: "update_sealed",
    description: `Change fields of one sealed product (only the fields you pass). A changed currentValue is also added to its price history. ${MONEY_NOTE}`,
    input: updateSealedSchema.extend({ sealedId }),
    policy: SET,
    run: async (ctx, { sealedId, ...patch }) => {
      const p = await updateSealed(ctx.dbUserId, sealedId, patch);
      if (!p) return notFound("Sealed product", sealedId);
      return ok({ ...sealedView(ctx, p), targetIds: { sealedId } }, `Updated sealed product ${sealedId}.`);
    },
  }),
  defineTool({
    name: "log_sealed_price",
    description: `Record a manual market price for one sealed product; it also becomes its current value. The same value in the last 2 minutes returns the existing entry with duplicateOf set; pass allowDuplicate to log it again. ${MONEY_NOTE}`,
    input: z.object({ sealedId, value: z.number().positive(), note: z.string().max(256).optional(), allowDuplicate: z.boolean().optional() }),
    policy: WRITE,
    serializeKey: (ctx) => `${ctx.grant.id}:log_sealed_price`,
    run: async (ctx, { sealedId, value, note, allowDuplicate }) => {
      const cents = Math.round(value * 100) / 100; // the column is numeric(12,2)
      if (cents < 0.01) return toolError("value must be at least 0.01.", "invalid_args");
      if (!(await getSealed(ctx.dbUserId, sealedId))) return notFound("Sealed product", sealedId);
      if (!allowDuplicate) {
        const dup = await findRecentDuplicate(ctx, "log_sealed_price", async (t) => {
          if (t.sealedId !== sealedId || typeof t.sealedPriceHistoryId !== "number") return null;
          const [p] = await db.select().from(sealedPriceHistory)
            .where(and(eq(sealedPriceHistory.id, t.sealedPriceHistoryId), eq(sealedPriceHistory.sealedProductId, sealedId)));
          return p && Number(p.value) === cents ? p.id : null;
        });
        if (dup) {
          const [price] = await db.select().from(sealedPriceHistory).where(eq(sealedPriceHistory.id, dup.id));
          return ok(
            { price: toOutput(price, ["value"]), currency: currencyOf(ctx), duplicateOf: dup.id, targetIds: { sealedId, sealedPriceHistoryId: dup.id } },
            dupSummary("log", "price", dup.at),
          );
        }
      }
      const price = await logSealedPrice(ctx.dbUserId, sealedId, cents, "manual", note);
      if (!price) return notFound("Sealed product", sealedId);
      return ok(
        { price: toOutput(price, ["value"]), currency: currencyOf(ctx), targetIds: { sealedId, sealedPriceHistoryId: price.id } },
        `Logged price for sealed product ${sealedId}.`,
      );
    },
  }),
  defineTool({
    name: "delete_sealed",
    description: `Soft-delete one sealed product: it moves to the bin and disappears from lists.`,
    input: z.object({ sealedId }),
    policy: { permissions: ["delete" as const], destructive: true, idempotent: true },
    run: async (ctx, { sealedId }) => {
      if (!(await softDeleteSealed(ctx.dbUserId, sealedId))) return notFound("Sealed product", sealedId);
      return ok({ sealedId, deleted: true, targetIds: { sealedId } }, `Moved sealed product ${sealedId} to the bin.`);
    },
  }),
];

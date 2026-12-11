import { z } from "zod";
import { getCard } from "../../services/cardService.js";
import {
  createTransaction, createTransactionSchema, getTransaction, getTransactionSummary, listTransactions, listTransactionsSchema,
  updateTransaction, updateTransactionSchema,
} from "../../services/transactionService.js";
import { dupSummary, findRecentDuplicate, nullEq } from "../duplicates.js";
import { currencyOf, defineTool, mcpActor, money, ok, toOutput, toolError } from "../registry.js";
import { notFound } from "./cards.js";

const READ = { permissions: ["read" as const], destructive: false };
const WRITE = { permissions: ["write" as const], destructive: false };
const SET = { ...WRITE, idempotent: true };
const MONEY_NOTE = "Money is in USD as numbers; currency.display is the user's preferred display currency (no conversion applied).";

export const transactionTools = [
  defineTool({
    name: "list_transactions",
    description: `List the user's buy/sell/trade/pull/gift transactions, newest first. Filter by type, card id or date range (YYYY-MM-DD); paginated (pageSize max 100). Returns { items, total, page, pageSize, currency }. ${MONEY_NOTE}`,
    input: listTransactionsSchema,
    policy: READ,
    run: async (ctx, args) => {
      const r = await listTransactions(ctx.dbUserId, args);
      const items = r.items.map((t) => toOutput(t, ["price"]));
      return ok(
        { items, total: r.total, page: r.page, pageSize: r.pageSize, currency: currencyOf(ctx) },
        `${items.length} of ${r.total} transactions (page ${r.page}).`,
      );
    },
  }),
  defineTool({
    name: "get_transaction",
    description: `Get one transaction by id, with a short summary of its card. ${MONEY_NOTE}`,
    input: z.object({ transactionId: z.number().int().positive() }),
    policy: READ,
    run: async (ctx, { transactionId }) => {
      const tx = await getTransaction(ctx.dbUserId, transactionId);
      if (!tx) return notFound("Transaction", transactionId);
      return ok({ transaction: toOutput(tx, ["price"]), currency: currencyOf(ctx) }, `Transaction ${transactionId} (${tx.type}).`);
    },
  }),
  defineTool({
    name: "get_transaction_summary",
    description: `Totals across all the user's transactions: count, total spent (buys), total earned (sells), net P/L and counts by type. ${MONEY_NOTE}`,
    input: z.object({}),
    policy: READ,
    run: async (ctx) => {
      const s = await getTransactionSummary(ctx.dbUserId);
      return ok(
        { ...s, totalSpent: money(s.totalSpent), totalEarned: money(s.totalEarned), netPl: money(s.netPl), currency: currencyOf(ctx) },
        `${s.total} transactions, net P/L ${s.netPl} USD.`,
      );
    },
  }),
  defineTool({
    name: "create_transaction",
    description: `Record a buy, sell, trade, pull or gift, optionally linked to one of the user's cards (cardId); that card's history shows it. With markCardSold (sell only) the card's status also becomes sold. The same card, type, price and date created in the last 2 minutes is returned instead, with duplicateOf set; pass allowDuplicate to create another. ${MONEY_NOTE}`,
    input: createTransactionSchema.extend({ markCardSold: z.boolean().default(false), allowDuplicate: z.boolean().optional() }),
    policy: WRITE,
    serializeKey: (ctx) => `${ctx.grant.id}:create_transaction`,
    run: async (ctx, { markCardSold, allowDuplicate, ...input }) => {
      if (markCardSold && (input.type !== "sell" || input.cardId === undefined)) {
        return toolError("markCardSold needs type 'sell' and a cardId.", "invalid_args");
      }
      const price = Math.round(input.price * 100) / 100; // numeric(12,2); compare and store the same value
      if (!allowDuplicate) {
        const dup = await findRecentDuplicate(ctx, "create_transaction", async (t) => {
          if (typeof t.transactionId !== "number") return null;
          const x = await getTransaction(ctx.dbUserId, t.transactionId);
          return x && nullEq(x.cardId, input.cardId) && x.type === input.type && Number(x.price) === price
            && x.transactionDate === input.transactionDate ? x.id : null;
        });
        if (dup) {
          const x = (await getTransaction(ctx.dbUserId, dup.id))!;
          // The first call may not have asked for markCardSold (or its card change may have been undone since).
          const card = markCardSold ? await getCard(ctx.dbUserId, input.cardId!) : null;
          const notSold = !!card && card.status !== "sold";
          return ok(
            {
              transaction: toOutput(x, ["price"]), currency: currencyOf(ctx), duplicateOf: dup.id,
              ...(card && { cardStatus: card.status }), targetIds: { transactionId: dup.id, cardId: x.cardId },
            },
            dupSummary("create", "transaction", dup.at)
              + (notSold ? " The card was NOT marked sold: call update_card with status 'sold' to do that." : ""),
          );
        }
      }
      const tx = await createTransaction(ctx.dbUserId, { ...input, price }, mcpActor(ctx), { markCardSold });
      if (!tx) return notFound("Card", input.cardId!);
      return ok(
        {
          transaction: toOutput(tx, ["price"]), currency: currencyOf(ctx), ...(markCardSold && { cardStatus: "sold" }),
          targetIds: { transactionId: tx.id, cardId: tx.cardId },
        },
        `Recorded ${tx.type} transaction ${tx.id}${markCardSold ? " and marked the card sold" : ""}.`,
      );
    },
  }),
  defineTool({
    name: "update_transaction",
    description: `Change fields of one transaction (only the fields you pass). A new cardId must be one of the user's cards. ${MONEY_NOTE}`,
    input: updateTransactionSchema.extend({ transactionId: z.number().int().positive() }),
    policy: SET,
    run: async (ctx, { transactionId, ...patch }) => {
      const tx = await updateTransaction(ctx.dbUserId, transactionId, patch);
      if (!tx) return notFound("Transaction or card", transactionId);
      return ok(
        { transaction: toOutput(tx, ["price"]), currency: currencyOf(ctx), targetIds: { transactionId, cardId: tx.cardId } },
        `Updated transaction ${transactionId}.`,
      );
    },
  }),
];

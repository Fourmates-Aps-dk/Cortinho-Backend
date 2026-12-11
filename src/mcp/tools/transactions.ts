import { z } from "zod";
import { getTransaction, getTransactionSummary, listTransactions, listTransactionsSchema } from "../../services/transactionService.js";
import { currencyOf, defineTool, money, ok, toOutput } from "../registry.js";
import { notFound } from "./cards.js";

const READ = { permissions: ["read" as const], destructive: false };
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
];

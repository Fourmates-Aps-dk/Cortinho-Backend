import { db } from "../../db.js";
import { cards, transactions, platforms } from "../../drizzle/schema.js";
import { eq, and, gte, lte, desc, count, isNull, SQL, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { patchSchema } from "../utils/schema.js";
import { WEB, recordCardEvent, type Actor } from "./cardEventService.js";

export const createTransactionSchema = z.object({
  cardId:          z.number().int().positive().optional(),
  type:            z.enum(["buy", "sell", "trade", "pull", "gift"]),
  price:           z.number().min(0).default(0),
  counterparty:    z.string().max(256).optional(),
  platformId:      z.number().int().optional(),
  platformCustom:  z.string().max(128).optional(),
  tradedFor:       z.string().max(256).optional(),
  note:            z.string().optional(),
  transactionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD"),
});

export const updateTransactionSchema = patchSchema(createTransactionSchema);

export const listTransactionsSchema = z.object({
  page:            z.coerce.number().int().positive().default(1),
  pageSize:        z.coerce.number().int().min(1).max(100).default(20),
  type:            z.enum(["buy", "sell", "trade", "pull", "gift", "all"]).default("all"),
  platformId:      z.coerce.number().int().optional(),
  startDate:       z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate:         z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  cardId:          z.coerce.number().int().optional(),
});

export type CreateTransactionInput = z.infer<typeof createTransactionSchema>;
export type ListTransactionsInput  = z.infer<typeof listTransactionsSchema>;

export async function listTransactions(userId: number, input: ListTransactionsInput) {
  const conditions: SQL[] = [eq(transactions.userId, userId)];

  if (input.type !== "all")  conditions.push(eq(transactions.type, input.type));
  if (input.platformId)      conditions.push(eq(transactions.platformId, input.platformId));
  if (input.cardId)          conditions.push(eq(transactions.cardId, input.cardId));
  if (input.startDate)       conditions.push(gte(transactions.transactionDate, input.startDate));
  if (input.endDate)         conditions.push(lte(transactions.transactionDate, input.endDate));

  const where  = and(...conditions);
  const offset = (input.page - 1) * input.pageSize;

  const [rows, [{ total }]] = await Promise.all([
    db.query.transactions.findMany({
      where,
      limit:   input.pageSize,
      offset,
      orderBy: desc(transactions.transactionDate),
      with:    { card: { columns: { id: true, name: true, setName: true, imageUrl: true } } },
    }),
    db.select({ total: count() }).from(transactions).where(where),
  ]);

  const n = Number(total);
  return { items: rows, total: n, page: input.page, pageSize: input.pageSize, totalPages: Math.ceil(n / input.pageSize) };
}

export async function getTransaction(userId: number, txId: number) {
  return db.query.transactions.findFirst({
    where: and(eq(transactions.id, txId), eq(transactions.userId, userId)),
    with:  { card: { columns: { id: true, name: true, setName: true, imageUrl: true } } },
  });
}

export async function createTransaction(userId: number, input: CreateTransactionInput, actor: Actor = WEB) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(transactions)
      .values({ ...input, userId, price: String(input.price) } as any)
      .returning();

    if (input.cardId !== undefined) {
      const [owned] = await tx
        .select({ id: cards.id })
        .from(cards)
        .where(and(eq(cards.id, input.cardId), eq(cards.userId, userId), isNull(cards.deletedAt)));
      if (owned) {
        await recordCardEvent(tx, {
          cardId: owned.id, userId, type: "transaction", actor,
          note: `${input.type} ${Number(input.price)} USD`,
        });
      }
    }
    return row;
  });
}

export async function updateTransaction(userId: number, txId: number, input: Partial<CreateTransactionInput>) {
  const [tx] = await db
    .update(transactions)
    .set({ ...input, ...(input.price !== undefined && { price: String(input.price) }), updatedAt: new Date() } as any)
    .where(and(eq(transactions.id, txId), eq(transactions.userId, userId)))
    .returning();
  return tx ?? null;
}

export async function deleteTransaction(userId: number, txId: number): Promise<boolean> {
  const [r] = await db
    .delete(transactions)
    .where(and(eq(transactions.id, txId), eq(transactions.userId, userId)))
    .returning({ id: transactions.id });
  return !!r;
}

export interface ExportRow {
  cardName:    string;
  set:         string;
  sellDate:    string;
  sellPrice:   number;
  buyDate:     string;
  buyPrice:    number;
  daysHeld:    number | null;
  gainLoss:    number;
}

type FifoTx = { id: number; type: string; cardId: number | null; transactionDate: string };

// FIFO: each sell consumes the earliest unmatched buy of the same card dated on or before it.
// Walks every sell in date order (not just the report year) so a buy used by an earlier
// year's sale is never matched again.
export function matchFifo<T extends FifoTx>(txs: T[]): Array<{ sell: T; buy: T | null }> {
  const byDate = [...txs].sort((a, b) => a.transactionDate.localeCompare(b.transactionDate) || a.id - b.id);
  const buys = byDate.filter((t) => t.type === "buy");
  const used = new Set<number>();
  return byDate.filter((t) => t.type === "sell").map((sell) => {
    const buy = sell.cardId
      ? buys.find((b) => b.cardId === sell.cardId && !used.has(b.id) && b.transactionDate <= sell.transactionDate) ?? null
      : null;
    if (buy) used.add(buy.id);
    return { sell, buy };
  });
}

export async function exportTransactionsCsv(userId: number, year: number): Promise<string> {
  const start = `${year}-01-01`;
  const end   = `${year}-12-31`;

  // Fetch all sell transactions in the year + all buy transactions (any year, for matching)
  const allTx = await db.query.transactions.findMany({
    where: eq(transactions.userId, userId),
    orderBy: [desc(transactions.transactionDate)],
    with: { card: { columns: { id: true, name: true, setName: true } } },
  });

  const matches = matchFifo(allTx);
  const rows: ExportRow[] = [];

  for (const { sell, buy: matchedBuy } of matches) {
    if (sell.transactionDate < start || sell.transactionDate > end) continue;

    const sellPrice = Number(sell.price);
    const buyPrice  = matchedBuy ? Number(matchedBuy.price) : 0;
    const daysHeld  = matchedBuy
      ? Math.round((new Date(sell.transactionDate).getTime() - new Date(matchedBuy.transactionDate).getTime()) / 86_400_000)
      : null;

    rows.push({
      cardName:  sell.card?.name ?? sell.platformCustom ?? "Unknown",
      set:       sell.card?.setName ?? "",
      sellDate:  sell.transactionDate,
      sellPrice,
      buyDate:   matchedBuy?.transactionDate ?? "",
      buyPrice,
      daysHeld,
      gainLoss:  +(sellPrice - buyPrice).toFixed(2),
    });
  }

  // CSV lines
  // Prefix dangerous leading chars to prevent CSV formula injection (Excel/Sheets)
  const esc = (v: string | number) => {
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };

  const header = ["Card", "Set", "Date Sold", "Sale Price ($)", "Date Bought", "Cost Basis ($)", "Days Held", "Gain / Loss ($)"].join(",");

  const dataRows = rows.map((r) =>
    [
      esc(r.cardName),
      esc(r.set),
      esc(r.sellDate),
      r.sellPrice.toFixed(2),
      esc(r.buyDate || "N/A"),
      r.buyPrice > 0 ? r.buyPrice.toFixed(2) : "N/A",
      r.daysHeld !== null ? r.daysHeld : "N/A",
      (r.gainLoss >= 0 ? "+" : "") + r.gainLoss.toFixed(2),
    ].join(",")
  );

  const totalEarned    = rows.reduce((s, r) => s + r.sellPrice, 0);
  const totalCost      = rows.reduce((s, r) => s + r.buyPrice,  0);
  const totalGain      = rows.reduce((s, r) => s + r.gainLoss,  0);

  const summary = [
    "",
    `"Tax Year",${year}`,
    `"Generated",${new Date().toISOString().slice(0, 10)}`,
    "",
    `"Total Sales",${totalEarned.toFixed(2)}`,
    `"Total Cost Basis",${totalCost.toFixed(2)}`,
    `"Net Capital Gain / Loss",${(totalGain >= 0 ? "+" : "") + totalGain.toFixed(2)}`,
    `"Transactions Included",${rows.length}`,
  ];

  return [header, ...dataRows, ...summary].join("\r\n");
}

export async function getTransactionSummary(userId: number) {
  const all = await db.query.transactions.findMany({ where: eq(transactions.userId, userId) });

  const totalSpent  = all.filter((t) => t.type === "buy").reduce((s, t)  => s + Number(t.price), 0);
  const totalEarned = all.filter((t) => t.type === "sell").reduce((s, t) => s + Number(t.price), 0);

  return {
    total:        all.length,
    totalSpent:   +totalSpent.toFixed(2),
    totalEarned:  +totalEarned.toFixed(2),
    netPl:        +(totalEarned - totalSpent).toFixed(2),
    byType: {
      buy:   all.filter((t) => t.type === "buy").length,
      sell:  all.filter((t) => t.type === "sell").length,
      trade: all.filter((t) => t.type === "trade").length,
      pull:  all.filter((t) => t.type === "pull").length,
      gift:  all.filter((t) => t.type === "gift").length,
    },
  };
}

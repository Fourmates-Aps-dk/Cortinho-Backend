import { z } from "zod";
import { getCollectionSummary, getDashboardStats, getPortfolioTimeline } from "../../services/statsService.js";
import { currencyOf, defineTool, money, ok, toOutput } from "../registry.js";

const READ = { permissions: ["read" as const], destructive: false };
const MONEY_NOTE = "Money is in USD as numbers; currency.display is the user's preferred display currency (no conversion applied).";

type Summary = Awaited<ReturnType<typeof getCollectionSummary>>;
const summaryOut = (s: Summary) => ({
  ...s,
  totalValue: money(s.totalValue),
  totalCost: money(s.totalCost),
  totalPl: money(s.totalPl),
  byCategory: Object.fromEntries(Object.entries(s.byCategory).map(([k, v]) => [k, { count: v.count, value: money(v.value) }])),
});
const timelineOut = (t: { date: string; value: number }[]) => t.map((p) => ({ date: p.date, value: money(p.value) }));

export const statsTools = [
  defineTool({
    name: "get_dashboard_stats",
    description: `Dashboard overview: collection summary (counts, total value, cost, P/L), a daily portfolio value timeline for the last year and the 8 most recent cards. ${MONEY_NOTE}`,
    input: z.object({}),
    policy: READ,
    run: async (ctx) => {
      const d = await getDashboardStats(ctx.dbUserId);
      const summary = summaryOut(d.summary);
      return ok(
        {
          summary,
          timeline: timelineOut(d.timeline),
          recentCards: d.recentCards.map((c) => toOutput(c, ["currentValue", "purchasePrice"])),
          currency: currencyOf(ctx),
        },
        `${summary.collectionCount} cards in collection worth ${summary.totalValue} USD.`,
      );
    },
  }),
  defineTool({
    name: "get_collection_summary",
    description: `Collection summary: card counts by status, total value, total cost, P/L and a per-category breakdown. ${MONEY_NOTE}`,
    input: z.object({}),
    policy: READ,
    run: async (ctx) => {
      const s = summaryOut(await getCollectionSummary(ctx.dbUserId));
      return ok({ ...s, currency: currencyOf(ctx) }, `${s.collectionCount} cards in collection worth ${s.totalValue} USD.`);
    },
  }),
  defineTool({
    name: "get_portfolio_timeline",
    description: `Daily total value of the user's collection over the last N days (7-365, default 90), as [{ date, value }]. ${MONEY_NOTE}`,
    input: z.object({ days: z.number().int().min(7).max(365).default(90) }),
    policy: READ,
    run: async (ctx, { days }) => {
      const points = timelineOut(await getPortfolioTimeline(ctx.dbUserId, days));
      return ok({ days, points, currency: currencyOf(ctx) }, `${points.length} daily points over ${days} days.`);
    },
  }),
];

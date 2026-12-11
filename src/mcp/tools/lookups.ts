// External lookups (eBay, JustTCG, PSA, CGC). PSA, CGC and JustTCG count against the same per-user limiter the web
// route uses (same name, max and Clerk-id key), so MCP and web share one budget. eBay uses the general `api` limiter
// by name, but the web side of it is keyed by IP (it runs before auth), so the counters are separate; MCP still
// can't exceed the web's per-minute max on its own. Upstream error text and keys never reach the model.
import { z } from "zod";
import { env } from "../../config/env.js";
import { consumeLimit } from "../../middleware/rateLimit.js";
import { getCard, updateCard } from "../../services/cardService.js";
import * as cgc from "../../services/cgcService.js";
import * as ebay from "../../services/ebayService.js";
import * as jt from "../../services/justTcgService.js";
import * as psa from "../../services/psaService.js";
import { currencyOf, defineTool, mcpActor, ok, toolError, type McpContext, type ToolResult } from "../registry.js";
import { notFound } from "./cards.js";

const LOOKUP = { permissions: ["lookups" as const], destructive: false, openWorld: true };
const LINK = { permissions: ["write" as const, "lookups" as const], destructive: false, idempotent: true, openWorld: true };
const MONEY_NOTE = "Prices are USD numbers; currency.display is the user's preferred display currency (no conversion applied).";
const GRADE_NOTE = `grade is "raw" or a grader and grade like "PSA 10", "BGS 9.5", "CGC 9", "SGC 10".`;

const real = {
  lookupPrices: ebay.lookupPrices, hasEbayCredentials: ebay.hasEbayCredentials,
  searchCards: jt.searchCards, getJtCard: jt.getCard, justTcgEnabled: jt.justTcgEnabled,
  psaLookup: psa.lookupCert, isPsaConfigured: psa.isPsaConfigured,
  cgcLookup: cgc.lookupCert, isCgcConfigured: cgc.isCgcConfigured,
};
let deps = real;
/** Tests replace service calls here (no network). Pass nothing to restore. NODE_ENV=test only. */
export function __setLookupDepsForTest(over: Partial<typeof real> = {}): void {
  if (env.NODE_ENV !== "test") throw new Error("MCP test hooks are only available when NODE_ENV=test");
  deps = { ...real, ...over };
}

type Service = "eBay" | "JustTCG" | "PSA" | "CGC";
// Name and max of the web limiter that guards the same service (see src/middleware/rateLimit.ts). Only PSA, CGC and
// JustTCG share counters with the web (keyed by Clerk id there too).
const LIMITERS: Record<Service, () => [string, number]> = {
  eBay: () => ["api", env.RATE_LIMIT_MAX], // /api/v1/prices has no limiter of its own; the web `api` limiter keys on IP, so not shared
  JustTCG: () => ["ai", env.AI_RATE_LIMIT_MAX], // the web justtcg router uses aiLimiter
  PSA: () => ["psa", env.PSA_RATE_LIMIT_MAX],
  CGC: () => ["cgc", env.CGC_RATE_LIMIT_MAX],
};

async function limited(ctx: McpContext, svc: Service): Promise<ToolResult | null> {
  const [name, max] = LIMITERS[svc]();
  const r = await consumeLimit(name, ctx.clerkUserId, max, env.RATE_LIMIT_WINDOW_MS);
  return r.ok ? null : toolError(`Too many ${svc} lookups. Try again in ${r.retryAfterSec}s.`, "rate_limited");
}
const notSetUp = (svc: string) => toolError(`${svc} lookups aren't set up on this server.`, "unavailable");

/** Maps a service failure to a tool error without exposing its message. */
function failure(svc: Service, err: unknown, what?: string): ToolResult {
  const status = err instanceof psa.PsaError || err instanceof cgc.CgcError || err instanceof jt.JustTcgError ? err.status : undefined;
  if (status === 404) return toolError(`${svc} has no record of ${what ?? "that"}.`, "not_found");
  if (status === 429) return toolError(`${svc} is rate limiting lookups. Try again later.`, "rate_limited");
  if (status === 503) return notSetUp(svc);
  return toolError(`${svc} didn't answer. Try again later.`, "unavailable");
}

const GRADERS: Record<string, number> = { PSA: 1, BGS: 2, CGC: 3, SGC: 4 }; // grading_companies ids used by pickVariant
/** "raw" -> {}, "PSA 10" -> grader + value, anything else -> null. */
function parseGrade(g: string | undefined): { company?: string; value?: string } | null {
  if (g === undefined || g.trim().toLowerCase() === "raw") return {};
  const m = /^(PSA|BGS|CGC|SGC)\s*(\d{1,2}(?:\.\d)?)$/i.exec(g.trim());
  return m ? { company: m[1].toUpperCase(), value: m[2] } : null;
}
const badGrade = () => toolError(`Unrecognised grade. ${GRADE_NOTE}`, "invalid_args");

export const lookupTools = [
  defineTool({
    name: "lookup_market_price",
    description: `Look up recent eBay prices for a card: median, average, range and a few listings, filtered to the exact grade. Slow and rate limited; prefer stored prices (get_card) when they are recent. ${GRADE_NOTE} ${MONEY_NOTE}`,
    input: z.object({ query: z.string().min(2).max(100), grade: z.string().max(20).optional() }),
    policy: LOOKUP,
    run: async (ctx, { query, grade }) => {
      const g = parseGrade(grade);
      if (!g) return badGrade();
      const limit = await limited(ctx, "eBay");
      if (limit) return limit;
      if (!deps.hasEbayCredentials()) return notSetUp("eBay price");
      try {
        const { currency: _usd, listings, ...r } = await deps.lookupPrices({ name: query, gradeCompany: g.company, gradeValue: g.value });
        return ok(
          { ...r, listings: listings.slice(0, 10), currency: currencyOf(ctx) },
          r.sampleSize === 0 ? "No matching eBay listings." : `Median ${r.medianPrice} USD from ${r.sampleSize} ${r.source} eBay listings (${r.confidence} confidence).`,
        );
      } catch (err) {
        return failure("eBay", err);
      }
    },
  }),
  defineTool({
    name: "search_justtcg",
    description: "Search JustTCG (licensed trading-card prices) for cards by name. Returns candidates with id, name, set, number and rarity; use an id with get_justtcg_price or link_card_to_justtcg. Pokemon only for now.",
    input: z.object({ query: z.string().min(2).max(100), game: z.enum(["pokemon"]).optional() }),
    policy: LOOKUP,
    run: async (ctx, { query }) => {
      const limit = await limited(ctx, "JustTCG");
      if (limit) return limit;
      if (!deps.justTcgEnabled()) return notSetUp("JustTCG");
      try {
        const items = await deps.searchCards(query);
        return ok({ items }, `${items.length} JustTCG candidates.`);
      } catch (err) {
        return failure("JustTCG", err);
      }
    },
  }),
  defineTool({
    name: "get_justtcg_price",
    description: `Get the JustTCG price of a card for a grade or raw condition. Give grade ("PSA 10") for slabs, or condition for raw cards (default near_mint). ${GRADE_NOTE} ${MONEY_NOTE}`,
    input: z.object({
      justtcgCardId: z.string().min(1).max(64),
      grade: z.string().max(20).optional(),
      condition: z.enum(["raw", "poor", "fair", "good", "very_good", "excellent", "near_mint", "mint", "gem_mint"]).optional(),
    }),
    policy: LOOKUP,
    run: async (ctx, { justtcgCardId, grade, condition }) => {
      const g = parseGrade(grade);
      if (!g) return badGrade();
      const limit = await limited(ctx, "JustTCG");
      if (limit) return limit;
      if (!deps.justTcgEnabled()) return notSetUp("JustTCG");
      try {
        const card = await deps.getJtCard(justtcgCardId);
        const p = jt.pickVariant(card, {
          isGraded: g.company !== undefined, gradeCompanyId: g.company ? GRADERS[g.company] : null, gradeValue: g.value ?? null,
          condition: condition ?? null, parallel: null,
        });
        const price = p && { price: p.price, variant: p.variant, status: p.status, updatedAt: p.updatedAt, marketCurrency: p.currency };
        return ok(
          { card: { id: card.id, name: card.name }, price, currency: currencyOf(ctx) },
          price ? `${card.name}: ${price.price} (${price.variant}).` : `${card.name}: no JustTCG price for that grade or condition.`,
        );
      } catch (err) {
        return failure("JustTCG", err, `card ${justtcgCardId}`);
      }
    },
  }),
  defineTool({
    name: "link_card_to_justtcg",
    description: "Link one of the user's cards to a JustTCG card id (from search_justtcg) so its JustTCG price can be tracked. The id is verified first; the change shows in the card's history.",
    input: z.object({ cardId: z.number().int().positive(), justtcgCardId: z.string().min(1).max(64) }),
    policy: LINK,
    run: async (ctx, { cardId, justtcgCardId }) => {
      const limit = await limited(ctx, "JustTCG");
      if (limit) return limit;
      if (!(await getCard(ctx.dbUserId, cardId))) return notFound("Card", cardId);
      if (!deps.justTcgEnabled()) return notSetUp("JustTCG");
      let name: string;
      try {
        name = (await deps.getJtCard(justtcgCardId)).name;
      } catch (err) {
        return failure("JustTCG", err, `card ${justtcgCardId}`);
      }
      const card = await updateCard(ctx.dbUserId, cardId, { justtcgCardId }, mcpActor(ctx));
      if (!card) return notFound("Card", cardId);
      return ok({ cardId, justtcgCardId, justtcgName: name, targetIds: { cardId } }, `Linked card ${cardId} to JustTCG "${name}".`);
    },
  }),
  defineTool({
    name: "lookup_psa_cert",
    description: "Look up a PSA certificate number (6-10 digits): card details, grade and population. Cert data does not change, so repeat lookups are served from a cache.",
    input: z.object({ certNumber: psa.certParamSchema.shape.certNumber }),
    policy: LOOKUP,
    run: async (ctx, { certNumber }) => {
      const limit = await limited(ctx, "PSA");
      if (limit) return limit;
      if (!deps.isPsaConfigured()) return notSetUp("PSA");
      try {
        const { raw: _raw, ...r } = await deps.psaLookup(certNumber);
        return ok({ ...r }, `PSA cert ${certNumber}: ${r.card.name}, grade ${r.card.gradeValue ?? "unknown"}${r.cached ? " (from cache)" : ""}.`);
      } catch (err) {
        return failure("PSA", err, `cert ${certNumber}`);
      }
    },
  }),
  defineTool({
    name: "lookup_cgc_cert",
    description: "Look up a CGC certificate number (10-13 digits): card details and grade. Cert data does not change, so repeat lookups are served from a cache.",
    input: z.object({ certNumber: cgc.cgcCertParamSchema.shape.certNumber }),
    policy: LOOKUP,
    run: async (ctx, { certNumber }) => {
      const limit = await limited(ctx, "CGC");
      if (limit) return limit;
      if (!deps.isCgcConfigured()) return notSetUp("CGC");
      try {
        const { raw: _raw, ...r } = await deps.cgcLookup(certNumber);
        return ok({ ...r }, `CGC cert ${certNumber}: ${r.card.name}, grade ${r.card.gradeValue ?? "unknown"}${r.cached ? " (from cache)" : ""}.`);
      } catch (err) {
        return failure("CGC", err, `cert ${certNumber}`);
      }
    },
  }),
];

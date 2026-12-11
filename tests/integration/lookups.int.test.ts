import { test, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { db } from "../../db.js";
import { cards, cardEvents } from "../../drizzle/schema.js";
import { env } from "../../src/config/env.js";
import { __setEnforceLimitsInTest, consumeLimit } from "../../src/middleware/rateLimit.js";
import { allTools, findTool, runTool, type McpContext } from "../../src/mcp/registry.js";
import { __setLookupDepsForTest } from "../../src/mcp/tools/lookups.js";
import { CgcError } from "../../src/services/cgcService.js";
import { JustTcgError } from "../../src/services/justTcgService.js";
import { PsaError } from "../../src/services/psaService.js";
import { closeDb, ctxFor, makeCard, makeUser, resetDb, policyShape } from "./helpers.js";

const call = (ctx: McpContext, name: string, args: unknown = {}) => runTool(findTool(name), ctx, args);
const data = (r: Awaited<ReturnType<typeof call>>) => r.structuredContent as any;
const errCode = (r: Awaited<ReturnType<typeof call>>) => data(r).error?.code;
const text = (r: Awaited<ReturnType<typeof call>>) => r.content[0].text;
const fresh = async (perms: ("read" | "write" | "lookups")[] = ["lookups", "write"]) => ctxFor((await makeUser()).id, perms);

const PSA_OK = { certNumber: "12345678", cached: true, card: { name: "Charizard", gradeValue: 10 }, population: { total: 5, higher: 0 }, raw: { secret: "x" } };
const CGC_OK = { certNumber: "1234567890", cached: false, card: { name: "Pikachu", gradeValue: 9.5 }, population: { total: null, higher: null }, raw: { secret: "x" } };
const never = (name: string) => async (): Promise<never> => { throw new Error(`${name} must not run`); };

before(async () => { await resetDb(); __setEnforceLimitsInTest(true); });
beforeEach(() => __setLookupDepsForTest());
after(async () => {
  __setLookupDepsForTest();
  __setEnforceLimitsInTest(false);
  await resetDb();
  await closeDb();
});

test("lookup tool policies", () => {
  for (const n of ["lookup_market_price", "search_justtcg", "get_justtcg_price", "lookup_psa_cert", "lookup_cgc_cert"]) {
    assert.deepEqual(policyShape(allTools().find((t) => t.name === n)?.policy), { permissions: ["lookups"], destructive: false }, n);
  }
  assert.deepEqual(policyShape(allTools().find((t) => t.name === "link_card_to_justtcg")?.policy), { permissions: ["write", "lookups"], destructive: false });
});

test("PSA lookups share the web limiter", async () => {
  const ctx = await fresh();
  __setLookupDepsForTest({ isPsaConfigured: () => true, psaLookup: never("psaLookup") as any });
  for (let i = 0; i < env.PSA_RATE_LIMIT_MAX; i++) {
    assert.equal((await consumeLimit("psa", ctx.clerkUserId, env.PSA_RATE_LIMIT_MAX, env.RATE_LIMIT_WINDOW_MS)).ok, true);
  }
  const r = await call(ctx, "lookup_psa_cert", { certNumber: "12345678" });
  assert.equal(errCode(r), "rate_limited");
  assert.match(text(r), /^Too many PSA lookups\. Try again in \d+s\.$/);
});

test("CGC lookups share the web limiter", async () => {
  const ctx = await fresh();
  __setLookupDepsForTest({ isCgcConfigured: () => true, cgcLookup: never("cgcLookup") as any });
  for (let i = 0; i < env.CGC_RATE_LIMIT_MAX; i++) await consumeLimit("cgc", ctx.clerkUserId, env.CGC_RATE_LIMIT_MAX, env.RATE_LIMIT_WINDOW_MS);
  assert.equal(errCode(await call(ctx, "lookup_cgc_cert", { certNumber: "1234567890" })), "rate_limited");
});

test("JustTCG shares the web ai limiter; eBay uses the api limiter (the web side of that one is keyed by IP, so counters differ)", async () => {
  const ai = await fresh();
  __setLookupDepsForTest({ justTcgEnabled: () => true, searchCards: never("searchCards") as any });
  for (let i = 0; i < env.AI_RATE_LIMIT_MAX; i++) await consumeLimit("ai", ai.clerkUserId, env.AI_RATE_LIMIT_MAX, env.RATE_LIMIT_WINDOW_MS);
  assert.equal(errCode(await call(ai, "search_justtcg", { query: "charizard" })), "rate_limited");

  const api = await fresh();
  __setLookupDepsForTest({ hasEbayCredentials: () => true, lookupPrices: never("lookupPrices") as any });
  for (let i = 0; i < env.RATE_LIMIT_MAX; i++) await consumeLimit("api", api.clerkUserId, env.RATE_LIMIT_MAX, env.RATE_LIMIT_WINDOW_MS);
  assert.equal(errCode(await call(api, "lookup_market_price", { query: "charizard" })), "rate_limited");
});

test("the limiter counts each tool call", async () => {
  const ctx = await fresh();
  __setLookupDepsForTest({ isPsaConfigured: () => true, psaLookup: async () => PSA_OK as any });
  for (let i = 0; i < env.PSA_RATE_LIMIT_MAX; i++) assert.ok(!(await call(ctx, "lookup_psa_cert", { certNumber: "12345678" })).isError);
  assert.equal(errCode(await call(ctx, "lookup_psa_cert", { certNumber: "12345678" })), "rate_limited");
});

test("unconfigured services are unavailable", async () => {
  const ctx = await fresh();
  __setLookupDepsForTest({
    isPsaConfigured: () => false, isCgcConfigured: () => false, justTcgEnabled: () => false, hasEbayCredentials: () => false,
    psaLookup: never("psa") as any, cgcLookup: never("cgc") as any, searchCards: never("jt") as any, lookupPrices: never("ebay") as any,
  });
  const c = await makeCard(ctx.dbUserId);
  for (const [name, args, msg] of [
    ["lookup_psa_cert", { certNumber: "12345678" }, "PSA"], ["lookup_cgc_cert", { certNumber: "1234567890" }, "CGC"],
    ["search_justtcg", { query: "charizard" }, "JustTCG"], ["get_justtcg_price", { justtcgCardId: "x" }, "JustTCG"],
    ["link_card_to_justtcg", { cardId: c.id, justtcgCardId: "x" }, "JustTCG"], ["lookup_market_price", { query: "charizard" }, "eBay price"],
  ] as const) {
    const r = await call(ctx, name, args);
    assert.equal(errCode(r), "unavailable", name);
    assert.equal(text(r), `${msg} lookups aren't set up on this server.`, name);
  }
});

test("PSA and CGC results are returned without the raw payload, and say when cached", async () => {
  const ctx = await fresh();
  __setLookupDepsForTest({
    isPsaConfigured: () => true, psaLookup: async () => PSA_OK as any, isCgcConfigured: () => true, cgcLookup: async () => CGC_OK as any,
  });
  const p = await call(ctx, "lookup_psa_cert", { certNumber: "12345678" });
  assert.equal(data(p).card.name, "Charizard");
  assert.equal(data(p).raw, undefined);
  assert.match(text(p), /from cache/);
  const c = await call(ctx, "lookup_cgc_cert", { certNumber: "1234567890" });
  assert.equal(data(c).card.gradeValue, 9.5);
  assert.doesNotMatch(text(c), /from cache/);
  assert.equal(errCode(await call(ctx, "lookup_psa_cert", { certNumber: "123" })), "invalid_args");
  assert.equal(errCode(await call(ctx, "lookup_cgc_cert", { certNumber: "12345678" })), "invalid_args"); // a PSA-length number
});

test("upstream failures map to not_found / unavailable and never leak upstream text", async () => {
  const ctx = await fresh();
  const secret = "token sk-live-SECRET leaked";
  __setLookupDepsForTest({ isPsaConfigured: () => true, psaLookup: async () => { throw new PsaError("No PSA record for cert 12345678", 404); } });
  assert.equal(errCode(await call(ctx, "lookup_psa_cert", { certNumber: "12345678" })), "not_found");
  for (const err of [new PsaError(secret, 502), new TypeError(secret), new PsaError(secret, 500)]) {
    __setLookupDepsForTest({ isPsaConfigured: () => true, psaLookup: async () => { throw err; } });
    const r = await call(ctx, "lookup_psa_cert", { certNumber: "12345678" });
    assert.equal(errCode(r), "unavailable");
    assert.equal(text(r), "PSA didn't answer. Try again later.");
    assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  }
  __setLookupDepsForTest({ isCgcConfigured: () => true, cgcLookup: async () => { throw new CgcError(secret, 502); } });
  assert.equal(text(await call(ctx, "lookup_cgc_cert", { certNumber: "1234567890" })), "CGC didn't answer. Try again later.");
  __setLookupDepsForTest({ hasEbayCredentials: () => true, lookupPrices: async () => { throw new Error(secret); } });
  const e = await call(ctx, "lookup_market_price", { query: "charizard" });
  assert.equal(text(e), "eBay didn't answer. Try again later.");
  assert.doesNotMatch(JSON.stringify(e), /SECRET/);
});

test("lookup_market_price returns numbers with a currency block and passes the grade", async () => {
  const ctx = await fresh();
  let seen: any;
  __setLookupDepsForTest({
    hasEbayCredentials: () => true,
    lookupPrices: async (p) => {
      seen = p;
      return { medianPrice: 120.5, avgPrice: 130, minPrice: 90, maxPrice: 200, sampleSize: 4, currency: "USD", source: "sold", confidence: "medium", listings: [{ title: "a", price: 120.5, url: "u" }] };
    },
  });
  const r = await call(ctx, "lookup_market_price", { query: "Charizard Base Set", grade: "PSA 10" });
  assert.deepEqual([seen.name, seen.gradeCompany, seen.gradeValue], ["Charizard Base Set", "PSA", "10"]);
  assert.strictEqual(data(r).medianPrice, 120.5);
  assert.deepEqual(data(r).currency, { stored: "USD", display: "USD" });
  await call(ctx, "lookup_market_price", { query: "Charizard", grade: "raw" });
  assert.deepEqual([seen.gradeCompany, seen.gradeValue], [undefined, undefined]);
  assert.equal(errCode(await call(ctx, "lookup_market_price", { query: "Charizard", grade: "mint-ish" })), "invalid_args");
});

const JT_CARD = {
  id: "jt-1", name: "Charizard",
  variants: [{ id: "v1", type: "raw", condition: "Near Mint", printing: "Holofoil", language: "English", markets: [{ region: "US", currency: "USD", price: 42.5 }] }],
};

test("JustTCG search and price", async () => {
  const ctx = await fresh();
  __setLookupDepsForTest({
    justTcgEnabled: () => true,
    searchCards: async () => [{ id: "jt-1", name: "Charizard", set: "Base", number: "4", rarity: "Rare" }],
    getJtCard: async () => JT_CARD as any,
  });
  assert.equal(data(await call(ctx, "search_justtcg", { query: "charizard", game: "pokemon" })).items[0].id, "jt-1");
  const p = data(await call(ctx, "get_justtcg_price", { justtcgCardId: "jt-1" }));
  assert.strictEqual(p.price.price, 42.5);
  assert.equal(p.currency.display, "USD");
  assert.equal(data(await call(ctx, "get_justtcg_price", { justtcgCardId: "jt-1", grade: "PSA 10" })).price, null);
  __setLookupDepsForTest({ justTcgEnabled: () => true, getJtCard: async () => { throw new JustTcgError(404, "nope"); } });
  assert.equal(errCode(await call(ctx, "get_justtcg_price", { justtcgCardId: "zzz" })), "not_found");
  __setLookupDepsForTest({ justTcgEnabled: () => true, getJtCard: async () => { throw new JustTcgError(503, "JustTCG is not configured"); } });
  assert.equal(errCode(await call(ctx, "get_justtcg_price", { justtcgCardId: "zzz" })), "unavailable");
});

test("link_card_to_justtcg with an unknown id is not_found and the card is unchanged", async () => {
  const ctx = await fresh();
  const c = await makeCard(ctx.dbUserId);
  __setLookupDepsForTest({ justTcgEnabled: () => true, getJtCard: async () => { throw new JustTcgError(404, "JustTCG card not found"); } });
  assert.equal(errCode(await call(ctx, "link_card_to_justtcg", { cardId: c.id, justtcgCardId: "nope" })), "not_found");
  const [row] = await db.select().from(cards).where(eq(cards.id, c.id));
  assert.equal(row.justtcgCardId, null);
  assert.equal((await db.select().from(cardEvents).where(eq(cardEvents.cardId, c.id))).length, 0);
});

test("link_card_to_justtcg saves the id as an mcp event; foreign and deleted cards are not_found", async () => {
  const ctx = await fresh();
  const other = await makeUser();
  const mine = await makeCard(ctx.dbUserId);
  const theirs = await makeCard(other.id);
  const gone = await makeCard(ctx.dbUserId);
  await db.update(cards).set({ deletedAt: new Date() }).where(eq(cards.id, gone.id));
  __setLookupDepsForTest({ justTcgEnabled: () => true, getJtCard: async () => JT_CARD as any });
  const r = await call(ctx, "link_card_to_justtcg", { cardId: mine.id, justtcgCardId: "jt-1" });
  assert.ok(!r.isError);
  assert.equal((await db.select().from(cards).where(eq(cards.id, mine.id)))[0].justtcgCardId, "jt-1");
  const events = await db.select().from(cardEvents).where(eq(cardEvents.cardId, mine.id));
  assert.equal(events.length, 1);
  assert.equal(events[0].source, "mcp");
  for (const id of [theirs.id, gone.id]) {
    assert.equal(errCode(await call(ctx, "link_card_to_justtcg", { cardId: id, justtcgCardId: "jt-1" })), "not_found");
  }
  assert.equal((await db.select().from(cards).where(eq(cards.id, theirs.id)))[0].justtcgCardId, null);
});

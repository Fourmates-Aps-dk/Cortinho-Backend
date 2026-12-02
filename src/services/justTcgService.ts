// JustTCG (https://justtcg.com) — licensed Pokémon/TCG prices, raw and graded.
// Uses API v2 (beta) because graded variants (PSA/BGS/CGC/SGC) only exist there; v1 is raw-only.
// Response shapes are read defensively: verify with scripts/check-justtcg.ts when a key is added.

import { env } from "../config/env.js";
import { cached } from "../cache/index.js";

const BASE = "https://api.justtcg.com/v2";
export const justTcgEnabled = () => Boolean(env.JUSTTCG_API_KEY);

export class JustTcgError extends Error {
  constructor(public status: number, message: string, public code?: string) { super(message); }
}

async function jtGet<T>(path: string, params: Record<string, string | undefined> = {}): Promise<T> {
  if (!env.JUSTTCG_API_KEY) throw new JustTcgError(503, "JustTCG is not configured");
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v) as [string, string][]);
  const res = await fetch(`${BASE}${path}${qs.size ? `?${qs}` : ""}`, {
    headers: { "x-api-key": env.JUSTTCG_API_KEY },
    signal: AbortSignal.timeout(8000),
  });
  const body = (await res.json().catch(() => ({}))) as { detail?: string; error?: string; title?: string; code?: string };
  if (!res.ok) throw new JustTcgError(res.status, body?.detail ?? body?.error ?? body?.title ?? `JustTCG HTTP ${res.status}`, body?.code);
  return body as T;
}

// ── Shapes (v2) ───────────────────────────────────────────────
type Named = string | { id?: string; name?: string } | null | undefined;
interface JtMarket { region?: string; currency?: string; price?: number | null; last_price?: number | null; price_status?: string; updated_at?: string | number | null }
export interface JtVariant {
  id: string;
  type?: "raw" | "graded";
  condition?: string | null;
  printing?: string | null;
  language?: string | null;
  grading?: { company?: string; grade?: number | null; canonical?: string } | null;
  markets?: JtMarket[];
}
export interface JtCard { id: string; name: string; number?: string | null; rarity?: string | null; set?: Named; game?: Named; variants?: JtVariant[] }

const nameOf = (v: Named) => (typeof v === "string" ? v : v?.name ?? v?.id ?? "");
const unwrap = <T>(body: unknown): T => ((body as { data?: T })?.data ?? body) as T;

// ── Search & lookup ───────────────────────────────────────────
export interface JtCandidate { id: string; name: string; set: string; number: string | null; rarity: string | null }

export async function searchCards(q: string, number?: string): Promise<JtCandidate[]> {
  const key = `justtcg:search:${q.toLowerCase()}:${number ?? ""}`;
  return cached(key, 24 * 3600, async () => {
    const cards = unwrap<JtCard[]>(await jtGet("/cards", { game: "pokemon", q, number, limit: "10" }));
    return (cards ?? []).map((c) => ({ id: c.id, name: c.name, set: nameOf(c.set), number: c.number ?? null, rarity: c.rarity ?? null }));
  });
}

export async function getCard(id: string): Promise<JtCard> {
  return cached(`justtcg:card:${id}`, 6 * 3600, async () => {
    // v2 returns `data` as a one-element array even for a single id
    const d = unwrap<JtCard | JtCard[]>(await jtGet(`/cards/${encodeURIComponent(id)}`, { graded: "include" }));
    const card = Array.isArray(d) ? d[0] : d;
    if (!card) throw new JustTcgError(404, "JustTCG card not found");
    return card;
  });
}

// ── Pick the variant that matches our card ────────────────────
const GRADERS: Record<number, string> = { 1: "PSA", 2: "BGS", 3: "CGC", 4: "SGC" };
// Our condition scale → TCG conditions (TCGplayer convention)
const CONDITIONS: Record<string, string> = {
  gem_mint: "Near Mint", mint: "Near Mint", near_mint: "Near Mint", raw: "Near Mint",
  excellent: "Lightly Played", very_good: "Moderately Played", good: "Moderately Played",
  fair: "Heavily Played", poor: "Damaged",
};

export interface OurCard { isGraded: boolean; gradeCompanyId: number | null; gradeValue: string | number | null; condition: string | null; parallel: string | null }
export interface JtPrice { price: number; currency: string; variant: string; status: string; updatedAt: string | number | null }

const usPrice = (v: JtVariant) => {
  const m = v.markets?.find((x) => !x.region || x.region === "NA" || x.region === "US") ?? v.markets?.[0];
  const price = m?.price ?? m?.last_price;
  return m && typeof price === "number" && price > 0 ? { m, price } : null;
};

export function pickVariant(card: JtCard, ours: OurCard): JtPrice | null {
  const variants = (card.variants ?? []).filter((v) => !v.language || v.language === "English");
  let matches: JtVariant[];
  let label: string;
  if (ours.isGraded && ours.gradeCompanyId && ours.gradeValue != null) {
    const company = GRADERS[ours.gradeCompanyId];
    const grade = Number(ours.gradeValue);
    matches = variants.filter((v) => (v.type === "graded" || v.grading) && v.grading?.company === company && Number(v.grading?.grade) === grade);
    label = `${company} ${grade}`;
  } else {
    const condition = CONDITIONS[ours.condition ?? "near_mint"] ?? "Near Mint";
    matches = variants.filter((v) => v.type !== "graded" && !v.grading && v.condition === condition);
    label = condition;
  }
  // Prefer the printing that matches our parallel (e.g. "Holofoil", "1st Edition"), else any priced one
  const parallel = ours.parallel?.toLowerCase();
  const ordered = parallel ? [...matches].sort((a, b) => Number((b.printing ?? "").toLowerCase().includes(parallel)) - Number((a.printing ?? "").toLowerCase().includes(parallel))) : matches;
  for (const v of ordered) {
    const p = usPrice(v);
    if (p) return {
      price: p.price,
      currency: p.m.currency ?? "USD",
      variant: [label, v.printing].filter(Boolean).join(" · "),
      status: p.m.price_status ?? "current",
      updatedAt: p.m.updated_at ?? null,
    };
  }
  return null;
}

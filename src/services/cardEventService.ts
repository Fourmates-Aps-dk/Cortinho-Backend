import { and, count, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db.js";
import { cardEvents, cards, type Card } from "../../drizzle/schema.js";
import { env } from "../config/env.js";
import { ValidationError } from "../middleware/errorHandler.js";
import { cleanName } from "../utils/cleanName.js";

/** Must match the card_events_type_check / card_events_source_check allowlists in drizzle/schema.ts. */
export const CARD_EVENT_TYPES = [
  "created", "updated", "status_changed", "price_logged", "graded",
  "transaction", "visibility_changed", "deleted", "restored", "note",
] as const;
export type CardEventType = (typeof CARD_EVENT_TYPES)[number];

export type Actor = { source: "web" | "mcp" | "import" | "system"; clientName?: string | null };
export const WEB: Actor = { source: "web" };

export type CardEvent = typeof cardEvents.$inferSelect;
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type Changes = Record<string, { from: unknown; to: unknown }>;

export const TRACKED_FIELDS = [
  "name", "category", "player", "team", "year", "setName", "cardNumber", "parallel", "serialNumber",
  "isRookie", "isAutographed", "isPatch", "isGraded", "gradeCompanyId", "gradeValue", "certNumber", "condition",
  "purchasePrice", "currentValue", "targetPrice", "purchaseDate", "acquisitionMethod", "priceSource",
  "imageUrl", "imageBackUrl", "notes", "status", "isPublic", "justtcgCardId",
] as const satisfies readonly (keyof Card)[];

const GRADE_FIELDS = ["isGraded", "gradeCompanyId", "gradeValue", "certNumber"];
/** Numeric columns: compared by value ("12.50" == 12.5). Text columns like cardNumber ("01" vs "1") are not. */
const NUMERIC_FIELDS = new Set<string>(["year", "gradeValue", "purchasePrice", "currentValue", "targetPrice"]);

function same(field: string, a: unknown, b: unknown): boolean {
  if (a instanceof Date || b instanceof Date) {
    return new Date(a as any).getTime() === new Date(b as any).getTime();
  }
  if (NUMERIC_FIELDS.has(field) && a != null && b != null) return Number(a) === Number(b);
  return a === b;
}

export function diffCard(before: Card, after: Card): Changes | null {
  const out: Changes = {};
  for (const f of TRACKED_FIELDS) {
    if (!same(f, before[f], after[f])) out[f] = { from: before[f], to: after[f] };
  }
  return Object.keys(out).length ? out : null;
}

export function eventTypeFor(changes: Changes): "status_changed" | "graded" | "visibility_changed" | "updated" {
  const keys = Object.keys(changes);
  if (keys.includes("status")) return "status_changed";
  if (keys.some((k) => GRADE_FIELDS.includes(k))) return "graded";
  if (keys.length === 1 && keys[0] === "isPublic") return "visibility_changed";
  return "updated";
}

// Target below the DB's 8192-byte CHECK: Postgres' jsonb text form adds a space after every ":" and ",".
const MAX_CHANGES_BYTES = 7800;
const STRING_LIMITS = [500, 250, 125, 60, 30, 15];

/** Code-point-safe cut (jsonb rejects lone surrogates) that also drops NUL (jsonb rejects it too). */
function clip(v: unknown, limit: number): unknown {
  if (typeof v === "string") {
    const cps = Array.from(v.replace(/\0/g, ""));
    return cps.length > limit ? cps.slice(0, limit).join("") + "…" : cps.join("");
  }
  if (Array.isArray(v)) return v.map((x) => clip(x, limit));
  if (v && typeof v === "object" && !(v instanceof Date)) {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x, limit)]));
  }
  return v;
}

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

/** Shrinks `changes` until its JSON fits the DB cap. Never throws, never exceeds. */
export function capChanges(changes: object | null | undefined): object | null {
  if (!changes) return null;
  for (const limit of STRING_LIMITS) {
    const c = clip(changes, limit) as object;
    if (bytes(c) <= MAX_CHANGES_BYTES) return c;
  }
  const flat = Object.fromEntries(Object.keys(changes).map((k) => [k, "[truncated]"]));
  return bytes(flat) <= MAX_CHANGES_BYTES ? flat : { truncated: true };
}

type EventInput = {
  cardId: number;
  userId: number;
  type: CardEventType;
  actor: Actor;
  changes?: object | null;
  note?: string | null;
  occurredAt?: Date;
};

const eventRow = (e: EventInput) => ({
  cardId: e.cardId,
  userId: e.userId,
  type: e.type,
  source: e.actor.source,
  clientName: cleanName(e.actor.clientName),
  changes: capChanges(e.changes),
  note: e.note ?? null,
  ...(e.occurredAt && { occurredAt: e.occurredAt }),
});

const insertEvent = (tx: Tx | typeof db, e: EventInput) => tx.insert(cardEvents).values(eventRow(e)).returning();

let failEvents = false;
/** Test hook (NODE_ENV=test only): makes recordCardEvent throw, to prove writes and events roll back together. */
export function forceCardEventFailure(on: boolean): void {
  if (env.NODE_ENV !== "test") throw new Error("forceCardEventFailure is test-only");
  failEvents = on;
}

export async function recordCardEvent(tx: Tx | typeof db, e: EventInput): Promise<void> {
  if (failEvents && env.NODE_ENV === "test") throw new Error("forced card event failure");
  await insertEvent(tx, e);
}

/** One multi-row insert for bulk paths; same per-event capping/cleaning as recordCardEvent. */
export async function recordCardEvents(tx: Tx | typeof db, events: EventInput[]): Promise<void> {
  if (failEvents && env.NODE_ENV === "test") throw new Error("forced card event failure");
  if (!events.length) return;
  await tx.insert(cardEvents).values(events.map(eventRow));
}

const ownCard = async (userId: number, cardId: number) =>
  (await db
    .select({ createdAt: cards.createdAt })
    .from(cards)
    .where(and(eq(cards.id, cardId), eq(cards.userId, userId), isNull(cards.deletedAt)))
    .limit(1))[0];

export async function listCardEvents(
  userId: number,
  cardId: number,
  opts: { page: number; pageSize: number },
): Promise<{ items: CardEvent[]; total: number } | null> {
  if (!(await ownCard(userId, cardId))) return null;
  const pageSize = Math.min(100, Math.max(1, Math.floor(opts.pageSize) || 1));
  const page = Math.max(1, Math.floor(opts.page) || 1);
  const where = and(eq(cardEvents.cardId, cardId), eq(cardEvents.userId, userId));
  const [items, [{ total }]] = await Promise.all([
    db.select().from(cardEvents).where(where)
      .orderBy(desc(cardEvents.occurredAt), desc(cardEvents.id))
      .limit(pageSize).offset((page - 1) * pageSize),
    db.select({ total: count() }).from(cardEvents).where(where),
  ]);
  return { items, total };
}

const FIFTY_YEARS_MS = 50 * 365.25 * 24 * 3600 * 1000;
/** Browser clocks run fast; accept a timestamp this far ahead of the server. */
const CLOCK_SKEW_MS = 60_000;

/** Body of POST /cards/:id/events. */
export const addCardNoteSchema = z.object({
  note: z.string().trim().min(1).max(2000),
  occurredAt: z.iso.datetime({ offset: true }).transform((s) => new Date(s)).optional(),
});

export async function addCardNote(
  userId: number,
  cardId: number,
  input: { note: string; occurredAt?: Date },
  actor: Actor,
): Promise<CardEvent | null> {
  const card = await ownCard(userId, cardId);
  if (!card) return null;
  const note = input.note.replace(/\0/g, "").trim();
  const len = Array.from(note).length;
  if (len < 1 || len > 2000) throw new ValidationError("note must be 1 to 2000 characters");
  const at = input.occurredAt;
  if (at && (Number.isNaN(at.getTime()) || at.getTime() > Date.now() + CLOCK_SKEW_MS || at.getTime() < card.createdAt.getTime() - FIFTY_YEARS_MS)) {
    throw new ValidationError("occurredAt must not be in the future, and no earlier than 50 years before the card was added");
  }
  const [row] = await insertEvent(db, { cardId, userId, type: "note", actor, note, occurredAt: at });
  return row;
}

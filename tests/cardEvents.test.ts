import { test } from "node:test";
import assert from "node:assert/strict";
import type { Card } from "../drizzle/schema.js";
import { TRACKED_FIELDS, capChanges, diffCard, eventTypeFor } from "../src/services/cardEventService.js";

const base = {
  id: 1, userId: 1, name: "Card", category: "other", player: null, team: null, year: null, setName: null,
  cardNumber: null, parallel: null, serialNumber: null, isRookie: false, isAutographed: false, isPatch: false,
  isGraded: false, gradeCompanyId: null, gradeValue: null, certNumber: null, condition: null,
  purchasePrice: "12.50", currentValue: null, targetPrice: null, targetAlertedAt: null, justtcgCardId: null,
  purchaseDate: null, acquisitionMethod: null, priceSource: null, imageUrl: null, imageBackUrl: null,
  notes: null, isPublic: false, status: "collection", deletedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0),
} as Card;

test("diff ignores untracked fields", () => {
  assert.equal(diffCard(base, { ...base, updatedAt: new Date(), targetAlertedAt: new Date() }), null);
});

test("diff compares numeric strings by value", () => {
  assert.equal(diffCard(base, { ...base, purchasePrice: 12.5 as any }), null);
  assert.deepEqual(diffCard(base, { ...base, purchasePrice: "13.00" }), { purchasePrice: { from: "12.50", to: "13.00" } });
});

test("diff compares dates by time value", () => {
  const a = { ...base, purchaseDate: new Date("2024-01-01T00:00:00Z") as any };
  assert.equal(diffCard(a, { ...a, purchaseDate: new Date("2024-01-01T00:00:00Z") as any }), null);
  assert.ok(diffCard(a, { ...a, purchaseDate: new Date("2024-01-02T00:00:00Z") as any }));
});

test("status change is status_changed", () => {
  assert.equal(eventTypeFor(diffCard(base, { ...base, status: "sold", isPublic: true })!), "status_changed");
});

test("grade change is graded", () => {
  assert.equal(eventTypeFor(diffCard(base, { ...base, isGraded: true, gradeValue: "10.0" })!), "graded");
});

test("visibility only is visibility_changed", () => {
  assert.equal(eventTypeFor(diffCard(base, { ...base, isPublic: true })!), "visibility_changed");
  assert.equal(eventTypeFor(diffCard(base, { ...base, isPublic: true, name: "X" })!), "updated");
});

test("capChanges: worst case (all fields, 20 kB strings both sides) stays under the cap", () => {
  const big = "é\u0001😀".repeat(5000);
  const changes = Object.fromEntries(TRACKED_FIELDS.map((f) => [f, { from: big, to: big + "x" }]));
  assert.equal(TRACKED_FIELDS.length, 29);
  const out = capChanges(changes)!;
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 7800);
  assert.deepEqual(Object.keys(out), [...TRACKED_FIELDS]);
});

test("capChanges: cuts long strings to 500 chars with an ellipsis, leaves small changes alone", () => {
  const out = capChanges({ notes: { from: null, to: "a".repeat(20_000) } }) as any;
  assert.equal(out.notes.to, "a".repeat(500) + "…");
  assert.equal(out.notes.from, null);
  const small = { name: { from: "a", to: "b" } };
  assert.deepEqual(capChanges(small), small);
});

test("capChanges: never splits a surrogate pair or keeps NUL", () => {
  const out = capChanges({ notes: { from: "\0a", to: "😀".repeat(600) } }) as any;
  assert.equal(out.notes.from, "a");
  assert.equal(Array.from(out.notes.to as string).length, 501);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)));
});

test("capChanges: absurd input falls back, never throws", () => {
  const wide = Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`k${i}`, { from: "x".repeat(900), to: "y" }]));
  const out = capChanges(wide);
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= 7800);
});

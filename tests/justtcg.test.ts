import { test } from "node:test";
import assert from "node:assert/strict";
import { pickVariant, type JtCard } from "../src/services/justTcgService.js";

const market = (price: number) => [{ region: "NA", currency: "USD", price, price_status: "current" }];
const card: JtCard = {
  id: "c1", name: "Charizard",
  variants: [
    { id: "nm-normal", type: "raw", condition: "Near Mint", printing: "Normal", markets: market(300) },
    { id: "nm-1st", type: "raw", condition: "Near Mint", printing: "1st Edition", markets: market(9000) },
    { id: "lp", type: "raw", condition: "Lightly Played", printing: "Normal", markets: market(200) },
    { id: "jp", type: "raw", condition: "Near Mint", printing: "Normal", language: "Japanese", markets: market(50) },
    { id: "psa10", type: "graded", condition: null, grading: { company: "PSA", grade: 10, canonical: "PSA 10" }, markets: market(20000) },
    { id: "psa9", type: "graded", condition: null, grading: { company: "PSA", grade: 9 }, markets: market(4000) },
    { id: "bgs95-unpriced", type: "graded", condition: null, grading: { company: "BGS", grade: 9.5 }, markets: [{ region: "NA", price: null }] },
  ],
};
const raw = { isGraded: false, gradeCompanyId: null, gradeValue: null, condition: "near_mint", parallel: null };

test("graded card gets the exact grader and grade", () => {
  assert.equal(pickVariant(card, { ...raw, isGraded: true, gradeCompanyId: 1, gradeValue: "10.0" })?.price, 20000);
  assert.equal(pickVariant(card, { ...raw, isGraded: true, gradeCompanyId: 1, gradeValue: 9 })?.price, 4000);
});

test("no price when the matching grade is unpriced or missing", () => {
  assert.equal(pickVariant(card, { ...raw, isGraded: true, gradeCompanyId: 2, gradeValue: "9.5" }), null);
  assert.equal(pickVariant(card, { ...raw, isGraded: true, gradeCompanyId: 4, gradeValue: 10 }), null);
});

test("raw card maps condition and prefers the matching printing; ignores non-English", () => {
  assert.equal(pickVariant(card, raw)?.price, 300);
  assert.equal(pickVariant(card, { ...raw, parallel: "1st Edition" })?.price, 9000);
  assert.equal(pickVariant(card, { ...raw, condition: "excellent" })?.price, 200);
});

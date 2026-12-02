// Live check of the JustTCG v2 response shape our service expects (uses 2 API calls).
// Run after setting JUSTTCG_API_KEY: npx tsx scripts/check-justtcg.ts [query]
import "../src/config/env.js";
import { searchCards, getCard, pickVariant } from "../src/services/justTcgService.js";

async function main() {
  const q = process.argv[2] ?? "Charizard";
  const results = await searchCards(q);
  console.log(`search "${q}": ${results.length} results`, results.slice(0, 3));
  if (!results.length) return process.exit(1);

  const card = await getCard(results[0].id);
  const variants = card.variants ?? [];
  console.log(`card ${card.id}: ${variants.length} variants; sample:`, JSON.stringify(variants.slice(0, 2), null, 2));
  console.log("graded variants:", variants.filter((v) => v.grading).map((v) => v.grading?.canonical ?? `${v.grading?.company} ${v.grading?.grade}`));
  console.log("raw NM pick:", pickVariant(card, { isGraded: false, gradeCompanyId: null, gradeValue: null, condition: "near_mint", parallel: null }));
  console.log("PSA 10 pick:", pickVariant(card, { isGraded: true, gradeCompanyId: 1, gradeValue: 10, condition: null, parallel: null }));
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });

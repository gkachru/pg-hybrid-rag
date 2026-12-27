/**
 * Example: per-language setup recommendations via recommendForLanguage.
 *
 * Demonstrates:
 * - Looking up the calibrated starting points for a language (embedder, dimensions,
 *   vectorMinScore, keywordMinScore) plus the structural flags (stemming, normalization, CJK)
 * - How each field maps onto migration- / construction- / query-time wiring
 *
 * Pure + dependency-free — no database or embedding API needed. Run it directly:
 *   bun run examples/recommend-setup.ts
 */

import { type LanguageRecommendation, recommendForLanguage } from "../src/index.js";

// A spread of scripts: native-stemmed Latin (en/de), Arabic (native stemmer + orthographic
// folds), Thai (no stemmer, digit normalization), CJK (pg_bigm), and an unknown code that
// falls back to the lenient multilingual default.
const LANGUAGES = ["en", "de", "ar", "th", "zh", "ja", "ko", "xx"];

function describe(lang: string, rec: LanguageRecommendation): string {
  const flags = [
    `stemming=${rec.stemming}`,
    rec.needsNormalization ? "normalize" : "no-normalize",
    rec.isCjk ? "cjk(pg_bigm)" : "non-cjk",
  ].join(", ");
  return `${lang.padEnd(4)} → ${rec.embedder} (${rec.dimensions}d, ≤${rec.maxTokens}tok), vectorMinScore=${rec.vectorMinScore}, keywordMinScore=${rec.keywordMinScore} | ${flags}`;
}

for (const lang of LANGUAGES) {
  console.log(describe(lang, recommendForLanguage(lang)));
}

// --- How to apply a recommendation (wiring sketch) ---
//
// const rec = recommendForLanguage("ar");
//
// // index-time: cap chunk size BELOW the model's truncation ceiling (rec.maxTokens). Bigger
// // isn't better for retrieval — start small (~256–512) and tune on your corpus.
// const chunker = new Chunker({ tokenLimit: Math.min(512, rec.maxTokens) });
//
// // install-time: size the embedding column to the model + enable the CJK migration leg
// await ragMigrate(db, { embeddingDimensions: rec.dimensions, cjk: rec.isCjk });
//
// // construction-time: only build a normalizer when the language needs one
// const normalizer = rec.needsNormalization ? new LanguageNormalizer() : undefined;
// const pipeline = new RagPipeline({ tenantId, db, embedder, normalizer });
//
// // query-time: use the model-calibrated floor (the 0.8 default is e5-tuned, too high for bge-m3)
// await pipeline.search(query, { language: "ar", vectorMinScore: rec.vectorMinScore,
//   keywordMinScore: rec.keywordMinScore });
//
// NOTE: `dimensions` is fixed per documents TABLE: all tenants sharing rag_documents share one
// vector(N) column. A model with other dimensions gets its own table through a store
// (`StoreManager`; see docs/how-to/multiple-embedding-models.md and examples/create-store.ts).
// More: docs/how-to/configure-embeddings.md and docs/how-to/tune-relevance.md.
console.log("\nSee docs/how-to/configure-embeddings.md and docs/how-to/tune-relevance.md.");

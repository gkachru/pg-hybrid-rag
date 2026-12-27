/**
 * Language fallback chain against a live Postgres, with the real adapter and indexer.
 *
 * Checks what mocks cannot: that each step is scoped to its own language's rows, is stemmed in that
 * language, and that the raw leg scores the adapter returns are on the scale `minMatch` expects.
 * Embeddings are hand-made so the cosine of every query/document pair is known.
 *
 * Gated by PG_INTEGRATION=1 (see indexUsage.test.ts for how to run).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  Bm25Fts,
  type EmbeddingProvider,
  type FtsStrategy,
  LanguageNormalizer,
  PostgresRagDatabase,
  RagIndexer,
  RagPipeline,
  type RagSearchOptions,
  ragMigrate,
  TsvectorFts,
} from "../../src/index.js";
import {
  createTestDb,
  DIM,
  dropTestDb,
  RUN_INTEGRATION,
  SQL_DIR,
  type TestDb,
  uuid,
} from "./pgHarness.js";

const TENANT = uuid(1);

/** Unit vector at cosine `cos` to axis 0, with the rest of its length on `axis`. */
function at(cos: number, axis: number): number[] {
  const v = new Array(DIM).fill(0);
  v[0] = cos;
  v[axis] = Math.sqrt(1 - cos * cos);
  return v;
}

/** Every query embeds to axis 0, so a document's cosine is the `cos` it was indexed with. */
const embedder: EmbeddingProvider = {
  embedQuery: async () => at(1, 1),
  embedDocuments: async () => {
    throw new Error("documents are indexed with precomputed embeddings");
  },
};

const DOCS = [
  { id: 1, language: "fr", cos: 0.5, content: "Consultez votre facture mensuelle" },
  { id: 2, language: "ar-SA", cos: 0.4, content: "تفعيل التجوال الدولي" },
  { id: 3, language: "en", cos: 0.7, content: "Activate international roaming" },
  { id: 4, language: "en", cos: 0.45, content: "Error E4021 means the SIM is locked" },
  { id: 5, language: "es", cos: 0.95, content: "Activar la itinerancia internacional" },
];

const OPTS = {
  language: "fr",
  fallbackLanguages: ["ar", "en"],
  minMatch: { vector: 0.6, keyword: 0.9 },
  vectorMinScore: 0.3,
} satisfies RagSearchOptions;

const sources = (results: Array<{ sourceId: string | null }>) => results.map((r) => r.sourceId);

function suite(label: string, dbName: string, fts: () => FtsStrategy, bm25: boolean) {
  describe.skipIf(!RUN_INTEGRATION)(`language fallback — ${label}`, () => {
    let testDb: TestDb;
    let db: PostgresRagDatabase;
    const normalizer = new LanguageNormalizer();
    const pipeline = (config = {}) =>
      new RagPipeline({ tenantId: TENANT, db, embedder, normalizer, ...config });

    beforeAll(async () => {
      testDb = await createTestDb(dbName);
      await ragMigrate(testDb.provider, { sqlDir: SQL_DIR, bm25 });
      // Few rows: probe every IVFFlat list so recall does not depend on clustering.
      db = new PostgresRagDatabase(testDb.provider, { fts: fts(), ivfflatProbes: 100 });
      const indexer = new RagIndexer({ tenantId: TENANT, db, embedder, normalizer });
      for (const { id, language, cos, content } of DOCS) {
        await indexer.index("faq", uuid(id), [{ content, index: 0, metadata: {} }], language, {
          embeddings: [at(cos, id + 1)],
        });
      }
    }, 120_000);
    afterAll(async () => {
      await dropTestDb(testDb, dbName);
    });

    test("falls through to the first language that reaches the threshold", async () => {
      const { results, diagnostics } = await pipeline().searchWithDiagnostics(
        "comment activer l'itinérance",
        OPTS,
      );
      // The Spanish document scores highest but is not in the chain; E4021 (0.45) is dropped.
      expect(sources(results)).toEqual([uuid(3)]);
      const { steps, matchedLanguage } = diagnostics.languageFallback ?? { steps: [] };
      expect(matchedLanguage).toBe("en");
      expect(steps.map((s) => s.language)).toEqual(["fr", "ar", "en"]);
      expect(steps.map((s) => s.topScores.vector?.toFixed(2))).toEqual(["0.50", "0.40", "0.70"]);
    });

    test("a base code reaches documents indexed under a regional variant", async () => {
      const results = await pipeline().search("comment activer l'itinérance", {
        ...OPTS,
        fallbackMinMatch: { vector: 0.35 },
      });
      expect(sources(results)).toEqual([uuid(2)]);
    });

    test("an exact code matches through the keyword threshold", async () => {
      const results = await pipeline().search("E4021", {
        ...OPTS,
        minMatch: { vector: 0.9, keyword: 0.9 },
      });
      expect(sources(results)).toEqual([uuid(4)]);
      expect(results[0].legScores?.keyword).toBe(1);
    });

    test("stems a translated query in the step's language", async () => {
      const queryTranslator = {
        translate: async (_q: string, ctx: { to: string }) =>
          ctx.to === "en" ? "activating roaming" : "تفعيل",
      };
      const search = async (config: object) =>
        (await pipeline(config).search("itinérance", OPTS))[0];
      // "activating" finds "Activate" only with the English stemmer.
      expect((await search({ queryTranslator })).legRanks?.fts).toBe(1);
      expect((await search({})).legRanks?.fts).toBeUndefined();
    });

    test("returns nothing when no language qualifies", async () => {
      const results = await pipeline().search("zzz", { ...OPTS, minMatch: { vector: 0.9 } });
      expect(results).toEqual([]);
    });
  });
}

suite("tsvector", "rag_lang_fallback", () => new TsvectorFts(), false);
suite("bm25", "rag_lang_fallback_bm25", () => new Bm25Fts(), true);

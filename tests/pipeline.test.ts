import { beforeEach, describe, expect, it, mock } from "bun:test";
import { AttributeFiltersUnsupportedError } from "../src/errors.js";
import type { RagDatabase, RerankerProvider, Segmenter } from "../src/interfaces.js";
import { assertValidFilter, FilterValidationError } from "../src/metadata/filterSchema.js";
import { RagPipeline } from "../src/RagPipeline.js";
import type { MetadataCatalog, RagResult } from "../src/types.js";

const mockEmbedQuery = mock(() => Promise.resolve(new Array(384).fill(0.5)));
const mockEmbedder = {
  embedQuery: mockEmbedQuery,
  embedDocuments: mock(() => Promise.resolve([])),
};

const defaultVectorRows = [
  {
    content: "Return policy: 30 days",
    sourceType: "faq",
    sourceId: "faq-1",
    metadata: '{"category":"returns"}',
  },
  {
    content: "Shipping takes 3-5 days",
    sourceType: "faq",
    sourceId: "faq-2",
    metadata: "{}",
  },
];

const defaultKeywordRows = [
  {
    content: "Return policy: 30 days",
    sourceType: "faq",
    sourceId: "faq-1",
    metadata: '{"category":"returns"}',
  },
];

let vectorRows = [...defaultVectorRows];
let keywordRows = [...defaultKeywordRows];
let ftsRows: typeof defaultVectorRows = [];
let lastSearchParams: Record<string, unknown> = {};

// RRF dedups by the chunk `id`. These fixtures identify a chunk by its sourceId
// (the same chunk shares a sourceId across legs; distinct chunks differ), so derive
// a stable id from it — falling back to a per-row key when sourceId is null.
const withIds = (rows: typeof defaultVectorRows) =>
  rows.map((r, i) => ({ ...r, id: r.sourceId ?? `null-${i}` }));

const mockDb: RagDatabase = {
  hybridSearch: mock(async (params) => {
    lastSearchParams = params;
    return {
      vectorRows: withIds([...vectorRows]),
      keywordRows: withIds([...keywordRows]),
      ftsRows: withIds([...ftsRows]),
    };
  }),
  insertChunks: mock(async () => {}),
  deleteBySource: mock(async () => {}),
  replaceSource: mock(async () => {}),
};

describe("RagPipeline", () => {
  let pipeline: RagPipeline;

  beforeEach(() => {
    vectorRows = [...defaultVectorRows];
    keywordRows = [...defaultKeywordRows];
    ftsRows = [];
    lastSearchParams = {};
    mockEmbedQuery.mockClear();
    (mockDb.hybridSearch as ReturnType<typeof mock>).mockClear();
    pipeline = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
    });
  });

  it("should embed query and return hybrid search results", async () => {
    const results = await pipeline.search("return policy", { language: "en" });
    expect(mockEmbedQuery).toHaveBeenCalledWith("return policy");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].content).toBe("Return policy: 30 days");
    expect(results[0].sourceType).toBe("faq");
    expect(results[0].metadata).toEqual({ category: "returns" });
  });

  it("should pass tenantId and language to db.hybridSearch", async () => {
    await pipeline.search("test", { language: "fr" });
    expect(lastSearchParams.tenantId).toBe("tenant-1");
    expect(lastSearchParams.language).toBe("fr");
    expect(lastSearchParams.query).toBe("test");
  });

  it("throws when no explicit query language is provided", async () => {
    // The implicit "en" default was removed (CODE_REVIEW #12): callers must declare the
    // query language so a non-English corpus isn't silently stemmed/scoped as English.
    await expect(pipeline.search("test")).rejects.toThrow(/language/);
  });

  it("should return empty array when no results from all legs", async () => {
    vectorRows = [];
    keywordRows = [];
    ftsRows = [];
    const results = await pipeline.search("nonexistent topic", { language: "en" });
    expect(results).toHaveLength(0);
  });

  it("should parse null metadata as empty object", async () => {
    vectorRows = [
      {
        content: "test",
        sourceType: "doc",
        sourceId: null as unknown as string,
        metadata: null as unknown as string,
      },
    ];
    keywordRows = [];
    ftsRows = [];
    const results = await pipeline.search("test", { language: "en" });
    expect(results[0].metadata).toEqual({});
  });

  it("document in both legs ranks higher than single-leg document", async () => {
    vectorRows = [
      { content: "Both legs doc", sourceType: "faq", sourceId: "f-1", metadata: "{}" },
      { content: "Vector only doc", sourceType: "faq", sourceId: "f-2", metadata: "{}" },
    ];
    keywordRows = [
      { content: "Both legs doc", sourceType: "faq", sourceId: "f-1", metadata: "{}" },
      { content: "Keyword only doc", sourceType: "faq", sourceId: "f-3", metadata: "{}" },
    ];
    ftsRows = [];
    const results = await pipeline.search("test", { language: "en" });
    expect(results[0].content).toBe("Both legs doc");
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });

  it("respects custom topK option", async () => {
    vectorRows = [
      { content: "A", sourceType: "faq", sourceId: "1", metadata: "{}" },
      { content: "B", sourceType: "faq", sourceId: "2", metadata: "{}" },
      { content: "C", sourceType: "faq", sourceId: "3", metadata: "{}" },
    ];
    keywordRows = [];
    ftsRows = [];
    const results = await pipeline.search("test", { topK: 2, language: "en" });
    expect(results).toHaveLength(2);
  });

  it("passes sourceTypes to db.hybridSearch", async () => {
    await pipeline.search("test", { sourceTypes: ["product", "faq"], language: "en" });
    expect(lastSearchParams.sourceTypes).toEqual(["product", "faq"]);
  });

  it("passes languages to db.hybridSearch", async () => {
    await pipeline.search("test", { languages: ["en", "hi"], language: "en" });
    expect(lastSearchParams.languages).toEqual(["en", "hi"]);
  });

  it("omits languages when not specified", async () => {
    await pipeline.search("test", { language: "en" });
    expect(lastSearchParams.languages).toBeUndefined();
  });

  it("infers query language from a single-entry languages filter when language is unset", async () => {
    await pipeline.search("test", { languages: ["es"] });
    expect(lastSearchParams.language).toBe("es");
  });

  it("throws for a multi-entry languages filter without an explicit language", async () => {
    // A multi-entry filter is ambiguous for query stemming — require an explicit `language`.
    await expect(pipeline.search("test", { languages: ["en", "hi"] })).rejects.toThrow(/language/);
  });

  it("explicit language takes precedence over a single-entry languages filter", async () => {
    await pipeline.search("test", { languages: ["es"], language: "fr" });
    expect(lastSearchParams.language).toBe("fr");
  });

  it("applies normalizer with the inferred language from a single-entry languages filter", async () => {
    const normalizeCall: string[] = [];
    const mockNormalizer = {
      normalize: (text: string, lang: string) => {
        normalizeCall.push(`${text}|${lang}`);
        return text;
      },
    };
    await pipeline.search("hola", { normalizer: mockNormalizer, languages: ["es"] });
    expect(normalizeCall.length).toBe(1);
    expect(normalizeCall[0]).toContain("|es");
  });

  it("passes a synonymLookup to db.hybridSearch", async () => {
    await pipeline.search("test", { language: "en" });
    expect(lastSearchParams.synonymLookup).toBeInstanceOf(Map);
  });

  it("loads synonyms into the lookup when a provider is set", async () => {
    const synonyms = {
      load: mock(async () => new Map([["en", new Map([["phones", ["smartphones"]]])]])),
      invalidate: mock(() => {}),
    };
    const pipelineWithSyn = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      synonyms,
    });
    await pipelineWithSyn.search("phones", { language: "en" });
    const lookup = lastSearchParams.synonymLookup as Map<string, Map<string, string[]>>;
    expect(lookup.get("en")?.get("phones")).toEqual(["smartphones"]);
  });

  it("minRelevance drops results below threshold relative to top score", async () => {
    vectorRows = [
      { content: "Top match", sourceType: "product", sourceId: "1", metadata: "{}" },
      { content: "Weak match", sourceType: "product", sourceId: "2", metadata: "{}" },
    ];
    keywordRows = [{ content: "Top match", sourceType: "product", sourceId: "1", metadata: "{}" }];
    ftsRows = [];
    const results = await pipeline.search("test", { minRelevance: 0.8, language: "en" });
    expect(results.length).toBe(1);
    expect(results[0].content).toBe("Top match");
  });

  it("FTS leg results appear in RRF fusion", async () => {
    vectorRows = [];
    keywordRows = [];
    ftsRows = [{ content: "FTS only doc", sourceType: "faq", sourceId: "fts-1", metadata: "{}" }];
    const results = await pipeline.search("test", { language: "en" });
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe("FTS only doc");
  });

  it("documents appearing in all 3 legs rank highest", async () => {
    vectorRows = [
      { content: "All three", sourceType: "faq", sourceId: "1", metadata: "{}" },
      { content: "Vector only", sourceType: "faq", sourceId: "2", metadata: "{}" },
    ];
    keywordRows = [
      { content: "All three", sourceType: "faq", sourceId: "1", metadata: "{}" },
      { content: "Keyword only", sourceType: "faq", sourceId: "3", metadata: "{}" },
    ];
    ftsRows = [
      { content: "All three", sourceType: "faq", sourceId: "1", metadata: "{}" },
      { content: "FTS only", sourceType: "faq", sourceId: "4", metadata: "{}" },
    ];
    const results = await pipeline.search("test", { language: "en" });
    expect(results[0].content).toBe("All three");
    const singleLegDocs = results.filter((r) => r.content !== "All three");
    for (const doc of singleLegDocs) {
      expect(results[0].score).toBeGreaterThan(doc.score);
    }
  });

  it("3-way weight configuration works", async () => {
    vectorRows = [{ content: "V doc", sourceType: "faq", sourceId: "1", metadata: "{}" }];
    keywordRows = [{ content: "K doc", sourceType: "faq", sourceId: "2", metadata: "{}" }];
    ftsRows = [{ content: "F doc", sourceType: "faq", sourceId: "3", metadata: "{}" }];

    const heavyVector = await pipeline.search("test", {
      vectorWeight: 5,
      keywordWeight: 0.1,
      ftsWeight: 0.1,
      language: "en",
    });
    expect(heavyVector[0].content).toBe("V doc");

    const heavyFts = await pipeline.search("test", {
      vectorWeight: 0.1,
      keywordWeight: 0.1,
      ftsWeight: 5,
      language: "en",
    });
    expect(heavyFts[0].content).toBe("F doc");
  });

  it("normalizer applied when normalizer + language provided", async () => {
    const normalizeCall: string[] = [];
    const mockNormalizer = {
      normalize: (text: string, lang: string) => {
        normalizeCall.push(`${text}|${lang}`);
        return text.replace("thnx", "thanks");
      },
    };
    await pipeline.search("thnx for help", {
      normalizer: mockNormalizer,
      language: "en",
    });
    expect(normalizeCall.length).toBe(1);
    expect(normalizeCall[0]).toContain("thnx for help");
    expect(mockEmbedQuery).toHaveBeenCalledWith("thanks for help");
  });

  it("fallback to original if normalization empties query", async () => {
    const mockNormalizer = { normalize: () => "   " };
    const results = await pipeline.search("test query", {
      normalizer: mockNormalizer,
      language: "en",
    });
    expect(results.length).toBeGreaterThan(0);
  });

  it("normalizer-empty fallback restores the normalized query, not the raw query", async () => {
    // When the normalizer empties the query, the lexical legs must fall back to the
    // lowercased/punctuation-stripped form ("test query"), NOT the raw query ("Test Query!").
    const mockNormalizer = { normalize: () => "" };
    await pipeline.search("Test Query!", { normalizer: mockNormalizer, language: "en" });
    expect(lastSearchParams.query).toBe("test query");
  });

  it("stop words are applied to the lexical legs but not the vector-leg embedding", async () => {
    const stopWords = {
      load: mock(async () => new Map([["en", new Set(["the", "in", "a"])]])),
      invalidate: mock(() => {}),
    };
    const pipelineWithStops = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      stopWords,
    });
    await pipelineWithStops.search("the best phone in a store", { language: "en" });
    // Vector leg embeds the natural-language query — stop words preserved for dense retrieval
    expect(mockEmbedQuery).toHaveBeenCalledWith("the best phone in a store");
    // Keyword + FTS legs receive the stop-word-stripped query
    expect(lastSearchParams.query).toBe("best phone store");
  });

  it("vector-leg embedding keeps normalizer output but not stop-word removal", async () => {
    const stopWords = {
      load: mock(async () => new Map([["en", new Set(["for"])]])),
      invalidate: mock(() => {}),
    };
    const mockNormalizer = {
      normalize: (text: string) => text.replace("thnx", "thanks"),
    };
    const pipelineWithStops = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      stopWords,
    });
    await pipelineWithStops.search("thnx for help", { normalizer: mockNormalizer, language: "en" });
    // Embedding: normalizer applied ("thnx"→"thanks"), stop word "for" preserved
    expect(mockEmbedQuery).toHaveBeenCalledWith("thanks for help");
    // Lexical legs: normalized AND stop word "for" removed
    expect(lastSearchParams.query).toBe("thanks help");
  });

  it("falls back to original query when all words are stop words", async () => {
    const stopWords = {
      load: mock(async () => new Map([["en", new Set(["the", "a", "an"])]])),
      invalidate: mock(() => {}),
    };
    const pipelineWithStops = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      stopWords,
    });
    await pipelineWithStops.search("the a an", { language: "en" });
    expect(mockEmbedQuery).toHaveBeenCalledWith("the a an");
  });

  it("stop-word fallback restores the normalized query, not the raw query", async () => {
    // When stop-word removal empties the query, the lexical legs must fall back to the
    // normalized form ("the dog"), NOT the raw query ("The Dog!") — otherwise the trigram
    // leg matches against un-lowercased, punctuation-bearing text and loses recall.
    const stopWords = {
      load: mock(async () => new Map([["en", new Set(["the", "dog"])]])),
      invalidate: mock(() => {}),
    };
    const pipelineWithStops = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      stopWords,
    });
    await pipelineWithStops.search("The Dog!", { language: "en" });
    expect(lastSearchParams.query).toBe("the dog");
  });

  it("strips trailing punctuation from query words", async () => {
    await pipeline.search("phones? price!", { language: "en" });
    expect(mockEmbedQuery).toHaveBeenCalledWith("phones price");
  });

  it("strips Hindi and Arabic trailing punctuation", async () => {
    await pipeline.search("फोन। هاتف؟", { language: "hi" });
    expect(mockEmbedQuery).toHaveBeenCalledWith("फोन هاتف");
  });

  it("applies the injected normalizer to the lexical query but not the embedding", async () => {
    const pipelineWithNorm = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      // Uppercase stand-in for orthographic folding, so the effect is observable.
      normalizer: { normalize: (t: string) => t.toUpperCase() },
    });
    await pipelineWithNorm.search("alef test", { language: "ar" });
    // Lexical legs get the normalized query…
    expect(lastSearchParams.query).toBe("ALEF TEST");
    // …but the embedding sees the un-folded (natural) query.
    expect(mockEmbedQuery).toHaveBeenCalledWith("alef test");
  });

  it("awaits an async normalizer for the lexical query", async () => {
    const pipelineWithNorm = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      normalizer: { normalize: async (t: string) => `A:${t}` },
    });
    await pipelineWithNorm.search("hi", { language: "ar" });
    expect(lastSearchParams.query).toBe("A:hi");
  });

  it("no injected normalizer leaves the lexical query unchanged", async () => {
    await pipeline.search("plain query", { language: "en" });
    expect(lastSearchParams.query).toBe("plain query");
  });

  describe("leg weights", () => {
    it("a weight of 0 disables the leg: skipped in the db and none of its rows are fused", async () => {
      keywordRows = [
        { content: "Keyword only", sourceType: "faq", sourceId: "kw-only", metadata: "{}" },
      ];
      const results = await pipeline.search("test", {
        language: "en",
        topK: 5,
        keywordWeight: 0,
      });
      expect(lastSearchParams.skipLegs).toEqual(["keyword"]);
      expect(results.map((r) => r.sourceId)).toEqual(["faq-1", "faq-2"]);
    });

    it("passes no skipLegs when every weight is non-zero", async () => {
      await pipeline.search("test", { language: "en" });
      expect(lastSearchParams).not.toHaveProperty("skipLegs");
    });
  });

  describe("reranking", () => {
    it("applies reranker when rerank=true and reranker is configured", async () => {
      const reranker = {
        rerank: mock(async (_query: string, results: unknown[], topN: number) => {
          const r = results as Array<{ content: string; score: number }>;
          return r
            .map((item) => ({ ...item, score: item.content === "B" ? 0.9 : 0.1 }))
            .sort((a, b) => b.score - a.score)
            .slice(0, topN);
        }),
      };
      vectorRows = [
        { content: "A", sourceType: "faq", sourceId: "1", metadata: "{}" },
        { content: "B", sourceType: "faq", sourceId: "2", metadata: "{}" },
      ];
      keywordRows = [];
      ftsRows = [];

      const pipelineWithReranker = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });
      const results = await pipelineWithReranker.search("test", { rerank: true, language: "en" });
      expect(reranker.rerank).toHaveBeenCalled();
      expect(results[0].content).toBe("B");
      expect(results[0].score).toBe(0.9);
    });

    it("reranks only topK by default, but a bounded union when rerankCandidates is set", async () => {
      // 6 distinct vector docs; topK=2.
      vectorRows = Array.from({ length: 6 }, (_, i) => ({
        content: `doc-${i}`,
        sourceType: "faq",
        sourceId: `faq-${i}`,
        metadata: "{}",
      }));
      keywordRows = [];
      ftsRows = [];

      let rerankInputCount = -1;
      const reranker = {
        rerank: mock(async (_q: string, results: RagResult[], topN: number) => {
          rerankInputCount = results.length;
          return results.slice(0, topN);
        }),
      };
      const p = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });

      // Default: reranker sees only the RRF top-K (2).
      const def = await p.search("test", { rerank: true, language: "en", topK: 2 });
      expect(rerankInputCount).toBe(2);
      expect(def).toHaveLength(2);

      // rerankCandidates=5: reranker sees the bounded union (5), still returns topK (2).
      const union = await p.search("test", {
        rerank: true,
        language: "en",
        topK: 2,
        rerankCandidates: 5,
        candidateMultiplier: 5,
      });
      expect(rerankInputCount).toBe(5);
      expect(union).toHaveLength(2);
    });

    it("trims a reranker that returns more than topK results to topK, best first", async () => {
      vectorRows = Array.from({ length: 6 }, (_, i) => ({
        content: `doc-${i}`,
        sourceType: "faq",
        sourceId: `faq-${i}`,
        metadata: "{}",
      }));
      keywordRows = [];
      ftsRows = [];
      // Ignores topN and returns every input, in reverse order, with descending scores.
      const reranker: RerankerProvider = {
        rerank: async (_q, results) =>
          [...results].reverse().map((r, i) => ({ ...r, score: 1 - i * 0.1 })),
      };
      const p = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });
      const results = await p.search("test", {
        rerank: true,
        language: "en",
        topK: 2,
        rerankCandidates: 5,
        candidateMultiplier: 5,
      });
      expect(results).toHaveLength(2);
      expect(results.map((r) => r.score)).toEqual([1, 0.9]);
    });

    it("returns at most topK fused results when the reranker throws", async () => {
      vectorRows = Array.from({ length: 6 }, (_, i) => ({
        content: `doc-${i}`,
        sourceType: "faq",
        sourceId: `faq-${i}`,
        metadata: "{}",
      }));
      keywordRows = [];
      ftsRows = [];
      const reranker: RerankerProvider = {
        rerank: async () => {
          throw new Error("Reranker API down");
        },
      };
      const p = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });
      const results = await p.search("test", {
        rerank: true,
        language: "en",
        topK: 2,
        rerankCandidates: 5,
        candidateMultiplier: 5,
      });
      expect(results.map((r) => r.content)).toEqual(["doc-0", "doc-1"]);
    });

    it("passes legs named vector/keyword/fts so fused results carry per-leg stats", async () => {
      const row = (content: string, sourceId: string, score: number) => ({
        content,
        sourceType: "faq",
        sourceId,
        metadata: "{}",
        score,
      });
      vectorRows = [row("A", "1", 0.9)] as typeof vectorRows;
      keywordRows = [row("A", "1", 0.4)] as typeof keywordRows;
      ftsRows = [];
      const p = new RagPipeline({ tenantId: "tenant-1", db: mockDb, embedder: mockEmbedder });
      const [top] = await p.search("test", { language: "en" });
      expect(top.legScores).toEqual({ vector: 0.9, keyword: 0.4 });
      expect(top.legRanks).toEqual({ vector: 1, keyword: 1 });
    });

    it("test_rerank_putback: reranker output (fresh objects) regains legScores/legRanks", async () => {
      vectorRows = [
        {
          content: "A",
          sourceType: "faq",
          sourceId: "1",
          chunkIndex: "0",
          metadata: "{}",
          score: 0.9,
        },
        {
          content: "B",
          sourceType: "faq",
          sourceId: "2",
          chunkIndex: "0",
          metadata: "{}",
          score: 0.8,
        },
      ] as typeof vectorRows;
      keywordRows = [];
      ftsRows = [];
      const reranker: RerankerProvider = {
        rerank: async (_q, results) =>
          results.map((r, i) => ({
            content: r.content,
            sourceType: r.sourceType,
            sourceId: r.sourceId,
            chunkIndex: r.chunkIndex,
            metadata: r.metadata,
            attributes: r.attributes,
            score: i === 0 ? 0.1 : 0.95,
          })),
      };
      const p = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });
      const results = await p.search("test", { rerank: true, language: "en" });
      expect(results[0].content).toBe("B");
      expect(results[0].score).toBe(0.95);
      expect(results[0].legScores).toEqual({ vector: 0.8 });
      expect(results[0].legRanks).toEqual({ vector: 2 });
    });

    it("test_rerank_error_fallback_keeps_stats", async () => {
      vectorRows = [
        {
          content: "A",
          sourceType: "faq",
          sourceId: "1",
          chunkIndex: "0",
          metadata: "{}",
          score: 0.9,
        },
      ] as typeof vectorRows;
      keywordRows = [];
      ftsRows = [];
      const reranker: RerankerProvider = {
        rerank: async () => {
          throw new Error("down");
        },
      };
      const p = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });
      const results = await p.search("test", { rerank: true, language: "en" });
      expect(results).toHaveLength(1);
      expect(results[0].legScores).toEqual({ vector: 0.9 });
      expect(results[0].legRanks).toEqual({ vector: 1 });
    });

    it("does not rerank when rerank=false (default)", async () => {
      const reranker = {
        rerank: mock(async (_q: string, results: unknown[]) => results),
      };
      const pipelineWithReranker = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });
      await pipelineWithReranker.search("test", { language: "en" });
      expect(reranker.rerank).not.toHaveBeenCalled();
    });

    it("gracefully degrades when reranker throws", async () => {
      const reranker = {
        rerank: mock(async () => {
          throw new Error("Reranker API down");
        }),
      };
      vectorRows = [{ content: "A", sourceType: "faq", sourceId: "1", metadata: "{}" }];
      keywordRows = [];
      ftsRows = [];
      const pipelineWithReranker = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });
      const results = await pipelineWithReranker.search("test", { rerank: true, language: "en" });
      expect(results).toHaveLength(1);
      expect(results[0].content).toBe("A");
    });

    it("applies rerankerMinAbsoluteScore cutoff", async () => {
      const reranker = {
        rerank: mock(async (_q: string, results: unknown[]) => {
          const r = results as Array<{ content: string; score: number }>;
          return r.map((item, i) => ({ ...item, score: i === 0 ? 0.8 : 0.005 }));
        }),
      };
      vectorRows = [
        { content: "High", sourceType: "faq", sourceId: "1", metadata: "{}" },
        { content: "Low", sourceType: "faq", sourceId: "2", metadata: "{}" },
      ];
      keywordRows = [];
      ftsRows = [];
      const pipelineWithReranker = new RagPipeline({
        tenantId: "tenant-1",
        db: mockDb,
        embedder: mockEmbedder,
        reranker,
      });
      const results = await pipelineWithReranker.search("test", {
        rerank: true,
        rerankerMinRelativeScore: 0, // isolate the absolute floor
        rerankerMinAbsoluteScore: 0.01,
        language: "en",
      });
      expect(results).toHaveLength(1);
      expect(results[0].content).toBe("High");
    });
  });

  describe("reranker score cutoffs", () => {
    // Reranker that assigns scores by content. Mirrors bge-reranker-v2-m3 via TEI:
    // even a strong match scores low in absolute terms (0.0711), a relevant doc lower
    // still (0.0075), and unrelated docs collapse toward zero (~2.6e-5).
    const SCORES: Record<string, number> = {
      "A relevant": 0.0711,
      "B relevant": 0.0075,
      "C noise": 0.0000263,
    };

    const rerankerWithScores = (scoreByContent: Record<string, number>): RerankerProvider => ({
      rerank: mock(async (_q: string, results: RagResult[]) =>
        results
          .map((r) => ({ ...r, score: scoreByContent[r.content] ?? 0 }))
          .sort((a, b) => b.score - a.score),
      ),
    });

    const threeDocs = () => {
      vectorRows = [
        { content: "A relevant", sourceType: "faq", sourceId: "1", metadata: "{}" },
        { content: "B relevant", sourceType: "faq", sourceId: "2", metadata: "{}" },
        { content: "C noise", sourceType: "faq", sourceId: "3", metadata: "{}" },
      ];
      keywordRows = [];
      ftsRows = [];
    };

    const pipelineWith = (reranker: RerankerProvider) =>
      new RagPipeline({ tenantId: "tenant-1", db: mockDb, embedder: mockEmbedder, reranker });

    it("relative cutoff (default) keeps relevant docs and drops only the unrelated tail", async () => {
      threeDocs();
      const results = await pipelineWith(rerankerWithScores(SCORES)).search("test", {
        rerank: true,
        language: "en",
      });
      const contents = results.map((r) => r.content);
      expect(contents).toContain("A relevant");
      expect(contents).toContain("B relevant"); // 10.6% of top → survives (the bug: 0.01 absolute dropped it)
      expect(contents).not.toContain("C noise"); // 0.037% of top → dropped
    });

    it("rerankerMinRelativeScore=0 disables the relative cutoff (keep all)", async () => {
      threeDocs();
      const results = await pipelineWith(rerankerWithScores(SCORES)).search("test", {
        rerank: true,
        rerankerMinRelativeScore: 0,
        language: "en",
      });
      expect(results).toHaveLength(3);
    });

    it("a result must clear both the relative and absolute floors", async () => {
      threeDocs();
      const results = await pipelineWith(rerankerWithScores(SCORES)).search("test", {
        rerank: true,
        rerankerMinRelativeScore: 0.01, // threshold 0.000711 → A, B pass
        rerankerMinAbsoluteScore: 0.01, // → only A clears the absolute floor
        language: "en",
      });
      expect(results.map((r) => r.content)).toEqual(["A relevant"]);
    });

    it("skips the relative cutoff when the top score is not positive (e.g. raw logits)", async () => {
      threeDocs();
      const results = await pipelineWith(
        rerankerWithScores({ "A relevant": -2.25, "B relevant": -4.82, "C noise": -9.77 }),
      ).search("test", { rerank: true, language: "en" });
      // Fraction-of-top is meaningless for negative scores → no relative drop.
      expect(results).toHaveLength(3);
    });
  });

  describe("fusion option", () => {
    it("defaults to RRF (rank-based) and ignores leg scores", async () => {
      // vector leg: 'lo' at position 0, 'hi' at position 1. RRF ranks by position → 'lo' first.
      vectorRows = [
        { content: "lo", sourceType: "faq", sourceId: "lo", metadata: "{}", score: 0.1 },
        { content: "hi", sourceType: "faq", sourceId: "hi", metadata: "{}", score: 0.9 },
      ] as typeof vectorRows;
      keywordRows = [];
      ftsRows = [];
      const out = await pipeline.search("q", { language: "en", topK: 2 });
      expect(out[0].content).toBe("lo");
    });

    it("fusion:'linear' orders by normalized score, not rank position", async () => {
      vectorRows = [
        { content: "lo", sourceType: "faq", sourceId: "lo", metadata: "{}", score: 0.1 },
        { content: "hi", sourceType: "faq", sourceId: "hi", metadata: "{}", score: 0.9 },
      ] as typeof vectorRows;
      keywordRows = [];
      ftsRows = [];
      const out = await pipeline.search("q", { language: "en", topK: 2, fusion: "linear" });
      expect(out[0].content).toBe("hi");
    });
  });

  it("sets stopWordsApplied only when a stop word was removed", async () => {
    const attrs: Record<string, unknown> = {};
    const tracer = {
      startActiveSpan: async <T>(
        name: string,
        fn: (span: {
          setAttribute: (k: string, v: unknown) => void;
          end: () => void;
        }) => Promise<T>,
      ) =>
        fn({
          setAttribute: (k, v) => {
            if (name === "rag-pipeline.search") attrs[k] = v;
          },
          end: () => {},
        }),
    };
    const stopWords = {
      load: async () => new Map(),
      loadMerged: async () => new Set(["the"]),
      invalidate: () => {},
    };
    const p = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      stopWords,
      tracer,
    });
    // Lowercasing and punctuation stripping change the query, but no stop word is removed.
    await p.search("Best Phone!", { language: "en" });
    expect(attrs.stopWordsApplied).toBe(false);
    await p.search("the best phone", { language: "en" });
    expect(attrs.stopWordsApplied).toBe(true);
  });

  it("uses loadMerged when available on stop words provider", async () => {
    const loadMergedMock = mock(async () => new Set(["the", "in", "a"]));
    const stopWords = {
      load: mock(async () => new Map()),
      loadMerged: loadMergedMock,
      invalidate: mock(() => {}),
    };
    const pipelineWithMerged = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      stopWords,
    });
    await pipelineWithMerged.search("the best phone in a store", { language: "en" });
    expect(loadMergedMock).toHaveBeenCalledWith("tenant-1");
    expect(stopWords.load).not.toHaveBeenCalled();
    // Lexical legs get the stripped query; vector leg keeps the natural query
    expect(lastSearchParams.query).toBe("best phone store");
    expect(mockEmbedQuery).toHaveBeenCalledWith("the best phone in a store");
  });

  it("segments the lexical query but leaves the embedding query natural", async () => {
    const seg: Segmenter = {
      segmentsLanguage: (l) => l === "th",
      segment: (t, l) => (l === "th" ? (t.match(/.{1,3}/gsu) ?? []).join(" ") : t),
    };
    const p = new RagPipeline({
      tenantId: "tenant-1",
      db: mockDb,
      embedder: mockEmbedder,
      segmenter: seg,
    });
    await p.search("กขคงจฉ", { language: "th" });
    // Lexical query handed to the DB legs is segmented (spaces inserted on 3-char boundaries).
    expect(lastSearchParams.query).toBe("กขค งจฉ");
    // The dense embedding sees the natural, unsegmented query.
    expect(mockEmbedQuery).toHaveBeenCalledWith("กขคงจฉ");
  });
});

describe("RagPipeline explicit attribute filter", () => {
  const supportingDb = (): RagDatabase =>
    Object.assign({}, mockDb, { supportsAttributeFilters: true as const });
  const mk = (db: RagDatabase) =>
    new RagPipeline({ tenantId: "tenant-1", db, embedder: mockEmbedder });
  const goodFilter = { key: "region", op: "equals", value: "EU" } as const;

  beforeEach(() => {
    lastSearchParams = {};
    mockEmbedQuery.mockClear();
    (mockDb.hybridSearch as ReturnType<typeof mock>).mockClear();
  });

  it("rejects an invalid filter with FilterValidationError before embedding", async () => {
    const p = mk(supportingDb());
    await expect(
      p.search("q", {
        language: "en",
        filter: { key: "region", op: "bogus", value: "x" } as never,
      }),
    ).rejects.toBeInstanceOf(FilterValidationError);
    expect(mockEmbedQuery).not.toHaveBeenCalled();
    expect(mockDb.hybridSearch).not.toHaveBeenCalled();
  });

  it("rejects filterLimits values that are not positive integers", () => {
    for (const bad of [Number.NaN, 0, -1, 1.5, undefined]) {
      expect(
        () =>
          new RagPipeline({
            tenantId: "tenant-1",
            db: supportingDb(),
            embedder: mockEmbedder,
            filterLimits: { maxConditions: bad as number },
          }),
      ).toThrow(/filterLimits.maxConditions must be a positive integer/);
    }
  });

  it("applies filterLimits from the pipeline config to the explicit filter", async () => {
    const many = {
      key: "region",
      op: "equals",
      value: Array.from({ length: 60 }, (_, i) => `r${i}`),
    };
    // Default maxListSize is 50.
    await expect(
      mk(supportingDb()).search("q", { language: "en", filter: many as never }),
    ).rejects.toBeInstanceOf(FilterValidationError);
    const raised = new RagPipeline({
      tenantId: "tenant-1",
      db: supportingDb(),
      embedder: mockEmbedder,
      filterLimits: { maxListSize: 100 },
    });
    await raised.search("q", { language: "en", filter: many as never });
    expect(lastSearchParams.attributeFilter).toBeDefined();
  });

  it("rejects with AttributeFiltersUnsupportedError when the db lacks the flag", async () => {
    const p = mk(mockDb);
    await expect(p.search("q", { language: "en", filter: goodFilter })).rejects.toBeInstanceOf(
      AttributeFiltersUnsupportedError,
    );
    expect(mockEmbedQuery).not.toHaveBeenCalled();
    expect(mockDb.hybridSearch).not.toHaveBeenCalled();
  });

  it("passes a validated filter to hybridSearch as attributeFilter", async () => {
    await mk(supportingDb()).search("q", { language: "en", filter: goodFilter });
    expect(lastSearchParams.attributeFilter).toEqual(assertValidFilter(goodFilter));
  });

  it("omits attributeFilter when no filter is given", async () => {
    await mk(mockDb).search("q", { language: "en" });
    expect(lastSearchParams.attributeFilter).toBeUndefined();
  });
});

describe("RagPipeline auto-filter", () => {
  const catalog: MetadataCatalog = {
    tenantId: "tenant-1",
    generatedAt: "2026-01-01T00:00:00Z",
    keys: [
      {
        ns: "knowmax",
        key: "region",
        registered: true,
        declaredType: "string",
        allowedValues: ["EU", "UK"],
        observed: [{ type: "string", articleCount: 3 }],
      },
      {
        ns: "knowmax",
        key: "tier",
        registered: true,
        declaredType: "string",
        observed: [{ type: "string", articleCount: 3 }],
      },
    ],
  };
  const explicit = { key: "tier", op: "equals", value: "gold" } as const;
  const generatedGood = { key: "region", op: "equals", value: "EU" } as const;

  const supportingDb = (): RagDatabase =>
    Object.assign({}, mockDb, { supportsAttributeFilters: true as const });
  const hybrid = mockDb.hybridSearch as ReturnType<typeof mock>;
  const warn = mock(() => {});
  const describeCatalog = mock(async () => catalog);
  const mkModel = (impl: () => Promise<unknown>) => ({ generateFilter: mock(impl) });
  const mk = (
    model?: ReturnType<typeof mkModel>,
    db: RagDatabase = supportingDb(),
    extra: { filterTimeoutMs?: number; filterLimits?: { maxStringLength: number } } = {},
  ) =>
    new RagPipeline({
      ...extra,
      tenantId: "tenant-1",
      db,
      embedder: mockEmbedder,
      filterModel: model,
      metadataCatalog: { describe: describeCatalog, invalidate: () => {} },
      logger: { info: () => {}, warn },
    });

  beforeEach(() => {
    vectorRows = [...defaultVectorRows];
    keywordRows = [...defaultKeywordRows];
    ftsRows = [];
    lastSearchParams = {};
    mockEmbedQuery.mockClear();
    hybrid.mockClear();
    warn.mockClear();
  });

  it("ANDs a valid generated filter with the explicit filter", async () => {
    const p = mk(mkModel(async () => generatedGood));
    const { diagnostics } = await p.searchWithDiagnostics("q", {
      language: "en",
      filter: explicit,
      autoFilter: true,
    });
    expect(diagnostics.generatedFilterStatus).toBe("applied");
    expect(diagnostics.explicitFilter).toEqual(explicit);
    expect(diagnostics.generatedFilter).toEqual(generatedGood);
    expect(diagnostics.retriedWithoutGeneratedFilter).toBe(false);
    expect(lastSearchParams.attributeFilter).toEqual({
      and: [assertValidFilter(explicit), assertValidFilter(generatedGood)],
    });
  });

  it("applies filterLimits from the pipeline config to a generated filter", async () => {
    // "region" (6 chars) exceeds maxStringLength 5, so the generated filter is invalid.
    const p = mk(
      mkModel(async () => generatedGood),
      supportingDb(),
      {
        filterLimits: { maxStringLength: 5 },
      },
    );
    const { diagnostics } = await p.searchWithDiagnostics("q", {
      language: "en",
      autoFilter: true,
    });
    expect(diagnostics.generatedFilterStatus).toBe("invalid");
    expect(diagnostics.generatedFilterErrors?.join(" ")).toContain("longer than 5");
  });

  it("drops an invalid generated filter with one warning", async () => {
    const bad = { key: "region", op: "equals", value: "Europe" };
    const p = mk(mkModel(async () => bad));
    const { diagnostics, results } = await p.searchWithDiagnostics("q", {
      language: "en",
      filter: explicit,
      autoFilter: true,
    });
    expect(diagnostics.generatedFilterStatus).toBe("invalid");
    expect(diagnostics.generatedFilterErrors?.length).toBeGreaterThan(0);
    expect(diagnostics.generatedFilter).toEqual(bad);
    expect(lastSearchParams.attributeFilter).toEqual(assertValidFilter(explicit));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(results.length).toBeGreaterThan(0);
  });

  it("treats a model rejection as status error and still returns results", async () => {
    const p = mk(
      mkModel(async () => {
        throw new Error("boom");
      }),
    );
    const { diagnostics, results } = await p.searchWithDiagnostics("q", {
      language: "en",
      autoFilter: true,
    });
    expect(diagnostics.generatedFilterStatus).toBe("error");
    expect(diagnostics.generatedFilterErrors?.[0]).toContain("boom");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(lastSearchParams.attributeFilter).toBeUndefined();
    expect(results.length).toBeGreaterThan(0);
  });

  it("reports none when the model returns null", async () => {
    const p = mk(mkModel(async () => null));
    const { diagnostics } = await p.searchWithDiagnostics("q", {
      language: "en",
      autoFilter: true,
    });
    expect(diagnostics.generatedFilterStatus).toBe("none");
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports not_requested when autoFilter is off", async () => {
    const model = mkModel(async () => generatedGood);
    const { diagnostics } = await mk(model).searchWithDiagnostics("q", { language: "en" });
    expect(diagnostics.generatedFilterStatus).toBe("not_requested");
    expect(model.generateFilter).not.toHaveBeenCalled();
  });

  it("retries once without the generated filter when all legs are empty", async () => {
    vectorRows = [];
    keywordRows = [];
    const p = mk(mkModel(async () => generatedGood));
    const { diagnostics, results } = await p.searchWithDiagnostics("q", {
      language: "en",
      filter: explicit,
      autoFilter: true,
    });
    expect(hybrid).toHaveBeenCalledTimes(2);
    expect(mockEmbedQuery).toHaveBeenCalledTimes(1);
    expect(hybrid.mock.calls[0][0].attributeFilter).toEqual({
      and: [assertValidFilter(explicit), assertValidFilter(generatedGood)],
    });
    expect(hybrid.mock.calls[1][0].attributeFilter).toEqual(assertValidFilter(explicit));
    expect(diagnostics.retriedWithoutGeneratedFilter).toBe(true);
    expect(diagnostics.generatedFilterStatus).toBe("applied");
    expect(results).toEqual([]);
  });

  it("does not retry when autoFilterRetryOnEmpty is false", async () => {
    vectorRows = [];
    keywordRows = [];
    const p = mk(mkModel(async () => generatedGood));
    const { diagnostics, results } = await p.searchWithDiagnostics("q", {
      language: "en",
      filter: explicit,
      autoFilter: true,
      autoFilterRetryOnEmpty: false,
    });
    expect(hybrid).toHaveBeenCalledTimes(1);
    expect(diagnostics.retriedWithoutGeneratedFilter).toBe(false);
    expect(results).toEqual([]);
  });

  it("throws when autoFilter is set without a filterModel", async () => {
    const p = mk(undefined);
    await expect(p.search("q", { language: "en", autoFilter: true })).rejects.toThrow(
      /filterModel/,
    );
    expect(hybrid).not.toHaveBeenCalled();
  });

  it("fails closed when a generated filter is applied on an unsupporting db", async () => {
    const model = mkModel(async () => generatedGood);
    const p = mk(model, mockDb);
    await expect(p.search("q", { language: "en", autoFilter: true })).rejects.toBeInstanceOf(
      AttributeFiltersUnsupportedError,
    );
    expect(hybrid).not.toHaveBeenCalled();
    expect(model.generateFilter).not.toHaveBeenCalled();
    expect(mockEmbedQuery).not.toHaveBeenCalled();
  });

  it("fails fast on an unsupporting db even when the model would return null", async () => {
    const model = mkModel(async () => null);
    const p = mk(model, mockDb);
    await expect(p.search("q", { language: "en", autoFilter: true })).rejects.toBeInstanceOf(
      AttributeFiltersUnsupportedError,
    );
    expect(model.generateFilter).not.toHaveBeenCalled();
    expect(mockEmbedQuery).not.toHaveBeenCalled();
    expect(hybrid).not.toHaveBeenCalled();
  });

  it("starts the model call and the embedding before either resolves", async () => {
    let releaseModel: (v: unknown) => void = () => {};
    let releaseEmbed: (v: number[]) => void = () => {};
    const model = mkModel(() => new Promise((r) => (releaseModel = r)));
    const embedder = {
      embedQuery: mock(() => new Promise<number[]>((r) => (releaseEmbed = r))),
      embedDocuments: mock(() => Promise.resolve([])),
    };
    const p = new RagPipeline({
      tenantId: "tenant-1",
      db: supportingDb(),
      embedder,
      filterModel: model,
      metadataCatalog: { describe: describeCatalog, invalidate: () => {} },
    });
    const pending = p.search("q", { language: "en", autoFilter: true });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(model.generateFilter).toHaveBeenCalledTimes(1);
    expect(embedder.embedQuery).toHaveBeenCalledTimes(1);
    releaseModel(null);
    releaseEmbed([0.5]);
    await pending;
  });

  describe("filterTimeoutMs deadline", () => {
    type Ctx = { signal?: AbortSignal };
    const asModel = (m: unknown) => m as ReturnType<typeof mkModel>;

    it("rejects a negative or non-finite filterTimeoutMs", () => {
      for (const filterTimeoutMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648]) {
        expect(() => mk(undefined, supportingDb(), { filterTimeoutMs })).toThrow(
          "filterTimeoutMs must be a non-negative number",
        );
      }
      expect(() => mk(undefined, supportingDb(), { filterTimeoutMs: 0 })).not.toThrow();
    });

    it("times out a slow model: status error, signal aborted, results still returned", async () => {
      const signals: AbortSignal[] = [];
      const model = {
        generateFilter: mock(
          (_q: string, _c: MetadataCatalog, ctx: Ctx) =>
            new Promise<unknown>(() => {
              if (ctx.signal) signals.push(ctx.signal);
            }),
        ),
      };
      const p = mk(asModel(model), supportingDb(), { filterTimeoutMs: 20 });
      const t0 = Date.now();
      const { diagnostics, results } = await p.searchWithDiagnostics("q", {
        language: "en",
        autoFilter: true,
      });
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(diagnostics.generatedFilterStatus).toBe("error");
      expect(diagnostics.generatedFilterErrors?.[0]).toMatch(/timed out after 20ms/);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(signals).toHaveLength(1);
      expect(signals[0].aborted).toBe(true);
      expect(lastSearchParams.attributeFilter).toBeUndefined();
      expect(results.length).toBeGreaterThan(0);
    });

    it("also bounds a slow catalog describe()", async () => {
      const model = mkModel(async () => generatedGood);
      const p = new RagPipeline({
        tenantId: "tenant-1",
        db: supportingDb(),
        embedder: mockEmbedder,
        filterModel: model,
        metadataCatalog: {
          describe: () => new Promise<MetadataCatalog>(() => {}),
          invalidate: () => {},
        },
        logger: { info: () => {}, warn },
        filterTimeoutMs: 20,
      });
      const { diagnostics, results } = await p.searchWithDiagnostics("q", {
        language: "en",
        autoFilter: true,
      });
      expect(diagnostics.generatedFilterStatus).toBe("error");
      expect(model.generateFilter).not.toHaveBeenCalled();
      expect(results.length).toBeGreaterThan(0);
    });

    it("a fast model is unaffected and its signal is not aborted", async () => {
      let seen: AbortSignal | undefined;
      const model = {
        generateFilter: mock(async (_q: string, _c: MetadataCatalog, ctx: Ctx) => {
          seen = ctx.signal;
          return generatedGood;
        }),
      };
      const p = mk(asModel(model), supportingDb(), { filterTimeoutMs: 50 });
      const { diagnostics } = await p.searchWithDiagnostics("q", {
        language: "en",
        autoFilter: true,
      });
      expect(diagnostics.generatedFilterStatus).toBe("applied");
      await new Promise((r) => setTimeout(r, 80)); // timer was cleared: nothing fires later
      expect(seen?.aborted).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    it("0 disables the deadline", async () => {
      const slow = mkModel(() => new Promise((r) => setTimeout(() => r(generatedGood), 60)));
      const p = mk(slow, supportingDb(), { filterTimeoutMs: 0 });
      const { diagnostics } = await p.searchWithDiagnostics("q", {
        language: "en",
        autoFilter: true,
      });
      expect(diagnostics.generatedFilterStatus).toBe("applied");
    });
  });

  it("search() returns the same results as searchWithDiagnostics().results", async () => {
    const p = mk(mkModel(async () => generatedGood));
    const opts = { language: "en", autoFilter: true } as const;
    const a = await p.search("return policy", opts);
    const b = await p.searchWithDiagnostics("return policy", opts);
    expect(a).toEqual(b.results);
  });
});

describe("RagPipeline vector delegations", () => {
  it("searchByVector delegates to db.vectorSearch with this tenant", async () => {
    mockEmbedQuery.mockClear();
    const vectorSearch = mock(async (_p: unknown) => []);
    const db = { ...mockDb, vectorSearch } as RagDatabase;
    const p = new RagPipeline({ tenantId: "tenant-9", db, embedder: mockEmbedder });
    const out = await p.searchByVector([1, 0], { topK: 2 });
    expect(out).toEqual([]);
    expect(vectorSearch).toHaveBeenCalledTimes(1);
    expect((vectorSearch.mock.calls[0][0] as { tenantId: string }).tenantId).toBe("tenant-9");
    // No query embedding for a caller-supplied vector.
    expect(mockEmbedQuery).not.toHaveBeenCalled();
  });
  it("findNearDuplicates delegates with this tenant and collapses per source", async () => {
    const row = (id: string, chunkIndex: string, score: number) => ({
      id,
      content: "c",
      sourceType: "faq",
      sourceId: "u1",
      chunkIndex,
      metadata: "{}",
      attributes: "[]",
      score,
    });
    const vectorSearch = mock(async (_p: unknown) => [row("a", "0", 0.95), row("b", "1", 0.97)]);
    const db = { ...mockDb, vectorSearch } as RagDatabase;
    const p = new RagPipeline({ tenantId: "tenant-9", db, embedder: mockEmbedder });
    const out = await p.findNearDuplicates({ vector: [1, 0] }, { threshold: 0.9 });
    expect(out).toHaveLength(1);
    expect(out[0].score).toBe(0.97);
    expect((vectorSearch.mock.calls[0][0] as { tenantId: string }).tenantId).toBe("tenant-9");
  });
});

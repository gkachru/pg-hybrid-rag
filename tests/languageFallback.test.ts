import { describe, expect, it, mock, spyOn } from "bun:test";
import type {
  LanguageDetector,
  QueryTranslator,
  RagDatabase,
  RagLogger,
  RerankerProvider,
} from "../src/interfaces.js";
import { buildLanguageSteps, codeGroups, usableDetectedCode } from "../src/languageFallback.js";
import { RagPipeline, type RagPipelineConfig } from "../src/RagPipeline.js";
import { recommendForLanguage } from "../src/recommend.js";
import type { HybridSearchParams, RagSearchOptions, RankedCandidate } from "../src/types.js";

describe("codeGroups", () => {
  it("expands a base code to its known regional variants", () => {
    expect(codeGroups("es")).toEqual([["es", "es-ES", "es-MX"]]);
    expect(codeGroups("zh")).toEqual([["zh", "zh-CN"]]);
    expect(codeGroups("th")).toEqual([["th"]]);
  });

  it("groups a regional code with its base when both are processed the same way", () => {
    expect(codeGroups("en-US")).toEqual([["en-US", "en"]]);
    expect(codeGroups("th-TH")).toEqual([["th-TH", "th"]]);
  });

  it("separates an unlisted regional code from its base", () => {
    // pt-BR uses the "simple" config and zh-TW is not routed to pg_bigm; their bases are.
    expect(codeGroups("pt-BR")).toEqual([["pt-BR"], ["pt", "pt-PT"]]);
    expect(codeGroups("zh-TW")).toEqual([["zh-TW"], ["zh", "zh-CN"]]);
  });

  it("never mixes stemming configs or CJK routing within a group", () => {
    for (const code of [
      "en-GB",
      "pt-BR",
      "zh-TW",
      "ar",
      "ar-MA",
      "es-MX",
      "ja-JP",
      "th-TH",
      "EN",
    ]) {
      for (const group of codeGroups(code)) {
        const routes = group.map((c) => {
          const { stemming, isCjk } = recommendForLanguage(c);
          return `${stemming}/${isCjk}`;
        });
        expect(new Set(routes).size).toBe(1);
      }
    }
  });
});

describe("buildLanguageSteps", () => {
  it("puts the query language first and marks the rest cross-language", () => {
    expect(buildLanguageSteps("fr", ["ar", "en"])).toEqual([
      { language: "fr", languages: ["fr", "fr-FR"], crossLanguage: false },
      { language: "ar", languages: ["ar", "ar-SA", "ar-EG"], crossLanguage: true },
      { language: "en", languages: ["en", "en-US", "en-IN"], crossLanguage: true },
    ]);
  });

  it("starts at the first fallback when the query language is unknown", () => {
    const steps = buildLanguageSteps(null, ["ar", "en"]);
    expect(steps.map((s) => [s.language, s.crossLanguage])).toEqual([
      ["ar", true],
      ["en", true],
    ]);
  });

  it("never searches a code twice", () => {
    expect(buildLanguageSteps("en", ["ar", "en"]).map((s) => s.language)).toEqual(["en", "ar"]);
    // "es" still covers the variants the es-MX step did not.
    expect(buildLanguageSteps("es-MX", ["es"])).toEqual([
      { language: "es-MX", languages: ["es-MX", "es"], crossLanguage: false },
      { language: "es-ES", languages: ["es-ES"], crossLanguage: false },
    ]);
  });

  it("keeps the order of regional fallbacks", () => {
    expect(buildLanguageSteps("fr", ["ar-SA", "ar-EG"]).slice(1)).toEqual([
      { language: "ar-SA", languages: ["ar-SA", "ar"], crossLanguage: true },
      { language: "ar-EG", languages: ["ar-EG"], crossLanguage: true },
    ]);
  });

  it("searches an unlisted regional code, then its base, both as the query's language", () => {
    expect(buildLanguageSteps("pt-BR", ["en"]).slice(0, 2)).toEqual([
      { language: "pt-BR", languages: ["pt-BR"], crossLanguage: false },
      { language: "pt", languages: ["pt", "pt-PT"], crossLanguage: false },
    ]);
  });
});

describe("usableDetectedCode", () => {
  it("accepts codes and rejects blank, undetermined and malformed values", () => {
    expect(usableDetectedCode(" ar-SA ")).toBe("ar-SA");
    for (const bad of [null, undefined, "", "und", "auto", "en,ar", 7]) {
      expect(usableDetectedCode(bad)).toBeNull();
    }
  });
});

type Rows = { vector?: Array<[string, number]>; keyword?: Array<[string, number]>; fts?: string[] };

const row = (id: string, score?: number): RankedCandidate => ({
  id,
  content: `content ${id}`,
  sourceType: "faq",
  sourceId: id,
  chunkIndex: "0",
  metadata: "{}",
  ...(score !== undefined ? { score } : {}),
});

/** Pipeline over a mock KB keyed by step language. `rows` may depend on the search params. */
function setup(
  kb: Record<string, Rows | ((p: HybridSearchParams) => Rows)>,
  config: Partial<RagPipelineConfig> = {},
) {
  const calls: HybridSearchParams[] = [];
  const db: RagDatabase = {
    supportsAttributeFilters: true,
    hybridSearch: async (p) => {
      calls.push(p);
      const entry = kb[p.language] ?? {};
      const r = typeof entry === "function" ? entry(p) : entry;
      return {
        vectorRows: (r.vector ?? []).map(([id, s]) => row(id, s)),
        keywordRows: (r.keyword ?? []).map(([id, s]) => row(id, s)),
        ftsRows: (r.fts ?? []).map((id) => row(id, 0.1)),
      };
    },
    insertChunks: async () => {},
    deleteBySource: async () => {},
    replaceSource: async () => {},
  };
  const embedQuery = mock(async (text: string) => [text.length]);
  const warn = mock((_obj: Record<string, unknown>, _msg: string) => {});
  const logger: RagLogger = { info: () => {}, warn };
  const pipeline = new RagPipeline({
    tenantId: "t1",
    db,
    embedder: { embedQuery, embedDocuments: async () => [] },
    logger,
    ...config,
  });
  return { pipeline, calls, embedQuery, warn };
}

const OPTS = {
  language: "fr",
  fallbackLanguages: ["ar", "en"],
  minMatch: { vector: 0.6, keyword: 0.9 },
  vectorMinScore: 0.3,
} satisfies RagSearchOptions;

const ids = (results: Array<{ sourceId: string | null }>) => results.map((r) => r.sourceId);

describe("language fallback chain", () => {
  it("stops at the query language when it has a match, and drops results below the threshold", async () => {
    const { pipeline, calls } = setup({
      fr: {
        vector: [
          ["fr-1", 0.8],
          ["fr-2", 0.5],
        ],
      },
      en: { vector: [["en-1", 0.99]] },
    });
    const { results, diagnostics } = await pipeline.searchWithDiagnostics("bonjour", OPTS);
    expect(ids(results)).toEqual(["fr-1"]); // no top-up from English
    expect(calls.map((c) => c.languages)).toEqual([["fr", "fr-FR"]]);
    expect(diagnostics.languageFallback).toEqual({
      queryLanguage: "fr",
      detection: "explicit",
      steps: [
        {
          language: "fr",
          languages: ["fr", "fr-FR"],
          translation: "not_requested",
          topScores: { vector: 0.8 },
          matchCount: 1,
        },
      ],
      matchedLanguage: "fr",
    });
  });

  it("falls through in order and embeds the query once", async () => {
    const { pipeline, calls, embedQuery } = setup({
      fr: { vector: [["fr-1", 0.4]] },
      en: { vector: [["en-1", 0.7]] },
    });
    const { results, diagnostics } = await pipeline.searchWithDiagnostics("itinérance", OPTS);
    expect(ids(results)).toEqual(["en-1"]);
    expect(calls.map((c) => c.language)).toEqual(["fr", "ar", "en"]);
    expect(embedQuery).toHaveBeenCalledTimes(1);
    expect(diagnostics.languageFallback?.matchedLanguage).toBe("en");
    expect(diagnostics.languageFallback?.steps.map((s) => s.topScores)).toEqual([
      { vector: 0.4 },
      {},
      { vector: 0.7 },
    ]);
  });

  it("returns an empty list when no language matches", async () => {
    const { pipeline } = setup({ en: { vector: [["en-1", 0.5]] } });
    const { results, diagnostics } = await pipeline.searchWithDiagnostics("x", OPTS);
    expect(results).toEqual([]);
    expect(diagnostics.languageFallback?.matchedLanguage).toBeNull();
    expect(diagnostics.languageFallback?.steps).toHaveLength(3);
  });

  it("matches on the keyword score alone, but not on an FTS hit alone", async () => {
    const { pipeline } = setup({
      fr: { fts: ["fr-1"] },
      ar: { keyword: [["ar-e4021", 1]] },
    });
    expect(ids(await pipeline.search("E4021", OPTS))).toEqual(["ar-e4021"]);
  });

  it("finds a match that fusion ranks below topK", async () => {
    const { pipeline } = setup({
      fr: {
        // "both" wins the fusion on two weak hits; "strong" is the only real match.
        vector: [
          ["strong", 0.61],
          ["both", 0.5],
        ],
        keyword: [["both", 0.4]],
      },
    });
    expect(ids(await pipeline.search("x", { ...OPTS, topK: 1 }))).toEqual(["strong"]);
  });

  it("measures minRelevance against the best match, not a better-fused non-match", async () => {
    const { pipeline } = setup({
      fr: {
        vector: [
          ["both", 0.5],
          ["strong", 0.61],
        ],
        keyword: [["both", 0.4]],
      },
    });
    // "both" fuses at about twice the score of "strong", so 0.9 would drop "strong".
    expect(ids(await pipeline.search("x", { ...OPTS, minRelevance: 0.9 }))).toEqual(["strong"]);
  });

  it("applies fallbackMinMatch field by field to other languages only", async () => {
    const { pipeline } = setup({
      fr: { vector: [["fr-1", 0.55]] },
      ar: { keyword: [["ar-1", 0.8]] }, // keyword threshold is still 0.9
      en: { vector: [["en-1", 0.5]] },
    });
    const results = await pipeline.search("x", { ...OPTS, fallbackMinMatch: { vector: 0.45 } });
    expect(ids(results)).toEqual(["en-1"]);
  });

  describe("detection", () => {
    const detector = (detect: LanguageDetector["detect"]) => ({ languageDetector: { detect } });

    it("uses the detected language", async () => {
      const detect = mock(async () => "en");
      const { pipeline, calls } = setup({ en: { vector: [["en-1", 0.9]] } }, detector(detect));
      const { diagnostics } = await pipeline.searchWithDiagnostics("Hello There?", {
        ...OPTS,
        language: "auto",
      });
      expect(calls.map((c) => c.language)).toEqual(["en"]);
      expect(diagnostics.languageFallback?.detection).toBe("detected");
      const [text, ctx] = detect.mock.calls[0] as unknown as [string, { tenantId: string }];
      expect(text).toBe("Hello There?"); // raw query
      expect(ctx.tenantId).toBe("t1");
    });

    it("does not call the detector when the caller knows the language", async () => {
      const detect = mock(() => "en");
      const { pipeline } = setup({}, detector(detect));
      await pipeline.search("x", OPTS);
      expect(detect).not.toHaveBeenCalled();
    });

    it("starts at the first fallback, with the fallback threshold, when unsure", async () => {
      const { pipeline, calls } = setup(
        { ar: { vector: [["ar-1", 0.5]] } },
        detector(() => null),
      );
      const { results, diagnostics } = await pipeline.searchWithDiagnostics("iPhone 15", {
        ...OPTS,
        language: "auto",
        fallbackMinMatch: { vector: 0.45 },
      });
      expect(ids(results)).toEqual(["ar-1"]);
      expect(calls.map((c) => c.language)).toEqual(["ar"]);
      expect(diagnostics.languageFallback).toMatchObject({
        queryLanguage: null,
        detection: "unknown",
      });
    });

    it("survives a detector that throws or hangs", async () => {
      let signal: AbortSignal | undefined;
      const failing: LanguageDetector["detect"][] = [
        () => {
          throw new Error("boom");
        },
        (_q, ctx) => {
          signal = ctx.signal;
          return new Promise(() => {});
        },
      ];
      for (const detect of failing) {
        const { pipeline, warn } = setup(
          { ar: { vector: [["ar-1", 0.9]] } },
          { ...detector(detect), languageDetectionTimeoutMs: 10 },
        );
        const { results, diagnostics } = await pipeline.searchWithDiagnostics("x", {
          ...OPTS,
          language: "auto",
        });
        expect(ids(results)).toEqual(["ar-1"]);
        expect(diagnostics.languageFallback?.detection).toBe("error");
        expect(warn).toHaveBeenCalledTimes(1);
      }
      expect(signal?.aborted).toBe(true);
    });
  });

  describe("translation", () => {
    it("feeds the translation to the embedding, lexical legs and reranker of that step", async () => {
      const translate = mock(async (_q: string, ctx: { to: string }) => `Roaming ${ctx.to}`);
      const rerankQueries: string[] = [];
      const reranker: RerankerProvider = {
        rerank: async (q, results) => {
          rerankQueries.push(q);
          return results.map((r) => ({ ...r, score: r.sourceId === "en-1" ? 0.9 : 0 }));
        },
      };
      const { pipeline, calls, embedQuery } = setup(
        { fr: { vector: [["fr-1", 0.7]] }, en: { vector: [["en-1", 0.7]] } },
        { queryTranslator: { translate }, reranker },
      );
      const { results, diagnostics } = await pipeline.searchWithDiagnostics("Itinérance", {
        ...OPTS,
        rerank: true,
        minMatch: { ...OPTS.minMatch, reranker: 0.5 },
      });
      expect(ids(results)).toEqual(["en-1"]);
      expect(calls.map((c) => c.query)).toEqual(["itinérance", "roaming ar", "roaming en"]);
      expect(embedQuery.mock.calls.map((c) => c[0])).toEqual([
        "itinérance",
        "roaming ar",
        "roaming en",
      ]);
      expect(rerankQueries).toEqual(["itinérance", "roaming en"]);
      expect(translate.mock.calls.map((c) => [c[0], c[1]])).toEqual([
        ["Itinérance", expect.objectContaining({ tenantId: "t1", from: "fr", to: "ar" })],
        ["Itinérance", expect.objectContaining({ tenantId: "t1", from: "fr", to: "en" })],
      ]);
      expect(diagnostics.languageFallback?.steps.map((s) => s.translation)).toEqual([
        "not_requested",
        "applied",
        "applied",
      ]);
      expect(diagnostics.languageFallback?.steps[2].translatedQuery).toBe("Roaming en");
    });

    it("does not translate when the query language answers", async () => {
      const translate = mock(async () => "x");
      const { pipeline } = setup(
        { fr: { vector: [["fr-1", 0.9]] } },
        { queryTranslator: { translate } },
      );
      await pipeline.search("x", OPTS);
      expect(translate).not.toHaveBeenCalled();
    });

    it("searches with the original query when translation throws, is blank or hangs", async () => {
      const failing: QueryTranslator["translate"][] = [
        async () => {
          throw new Error("boom");
        },
        async () => "  ",
        () => new Promise(() => {}),
      ];
      for (const translate of failing) {
        const { pipeline, calls, warn } = setup(
          { ar: { vector: [["ar-1", 0.9]] } },
          { queryTranslator: { translate }, queryTranslationTimeoutMs: 10 },
        );
        const { results, diagnostics } = await pipeline.searchWithDiagnostics("Bonjour", OPTS);
        expect(ids(results)).toEqual(["ar-1"]);
        expect(calls[1].query).toBe("bonjour");
        expect(diagnostics.languageFallback?.steps[1].translation).toBe("error");
        expect(warn).toHaveBeenCalledTimes(1);
      }
    });

    it("gives the translator 1500 ms by default", async () => {
      const { pipeline } = setup(
        { ar: { vector: [["ar-1", 0.9]] } },
        { queryTranslator: { translate: async () => "t" } },
      );
      const timer = spyOn(globalThis, "setTimeout");
      try {
        await pipeline.search("Bonjour", OPTS);
        expect(timer.mock.calls.map(([, ms]) => ms)).toEqual([1500]);
      } finally {
        timer.mockRestore();
      }
    });

    it("tells the per-search normalizer which language the text is in", async () => {
      const seen: string[] = [];
      const normalizer = {
        normalize: (text: string, language: string) => {
          seen.push(`${language}:${text}`);
          return text;
        },
      };
      const { pipeline } = setup({});
      await pipeline.search("q", { ...OPTS, fallbackLanguages: ["en"], normalizer });
      const translating = setup({}, { queryTranslator: { translate: async () => "t" } });
      await translating.pipeline.search("q", { ...OPTS, fallbackLanguages: ["en"], normalizer });
      expect(seen).toEqual(["fr:q", "fr:q", "fr:q", "en:t"]);
    });
  });

  describe("reranking", () => {
    const scored = (scores: Record<string, number>): RerankerProvider => ({
      rerank: async (_q, results) =>
        results.map((r) => ({ ...r, score: scores[r.sourceId ?? ""] ?? 0 })),
    });
    const RERANK = {
      ...OPTS,
      rerank: true,
      minMatch: { vector: 0.6, keyword: 0.9, reranker: 0.5 },
      fallbackMinMatch: { reranker: 0.05 },
    } satisfies RagSearchOptions;

    it("lets the reranker score decide, with a looser fallback threshold", async () => {
      const { pipeline } = setup(
        {
          fr: { vector: [["fr-1", 0.95]] }, // high cosine, but the reranker rejects it
          en: { vector: [["en-1", 0.4]] }, // low cosine, but the reranker accepts it
        },
        { reranker: scored({ "fr-1": 0.3, "en-1": 0.2 }) },
      );
      const { results, diagnostics } = await pipeline.searchWithDiagnostics("x", RERANK);
      expect(ids(results)).toEqual(["en-1"]);
      expect(diagnostics.languageFallback?.steps[0].topScores).toEqual({
        vector: 0.95,
        reranker: 0.3,
      });
    });

    it("uses the leg thresholds when the reranker fails", async () => {
      const { pipeline } = setup(
        { fr: { vector: [["fr-1", 0.5]] }, ar: { vector: [["ar-1", 0.7]] } },
        {
          reranker: {
            rerank: async () => {
              throw new Error("down");
            },
          },
        },
      );
      expect(ids(await pipeline.search("x", RERANK))).toEqual(["ar-1"]);
    });

    it("finds a match below the rerank depth when the reranker fails", async () => {
      const { pipeline } = setup(
        {
          fr: {
            vector: [
              ["weak", 0.5],
              ["code", 0.4],
            ],
            keyword: [
              ["weak", 0.4],
              ["code2", 1],
            ],
          },
        },
        {
          reranker: {
            rerank: async () => {
              throw new Error("down");
            },
          },
        },
      );
      expect(ids(await pipeline.search("x", { ...RERANK, topK: 1 }))).toEqual(["code2"]);
    });

    it("uses the leg thresholds when no reranker threshold is set", async () => {
      const { pipeline } = setup(
        { fr: { vector: [["fr-1", 0.5]] }, ar: { vector: [["ar-1", 0.7]] } },
        { reranker: scored({ "fr-1": 0.99, "ar-1": 0.01 }) },
      );
      const results = await pipeline.search("x", { ...OPTS, rerank: true });
      expect(ids(results)).toEqual(["ar-1"]);
      expect(results[0].score).toBe(0.01);
    });
  });

  describe("autoFilter", () => {
    const filterConfig = (generateFilter: () => Promise<unknown>) => ({
      filterModel: { generateFilter },
      metadataCatalog: {
        describe: async (tenantId: string) => ({
          tenantId,
          generatedAt: "2026-01-01T00:00:00Z",
          keys: [{ ns: "global", key: "brand", registered: true, observed: [] }],
        }),
        invalidate: () => {},
      },
    });
    const brand = { key: "brand", op: "equals", value: "acme" };

    it("generates the filter once and keeps it while another language matches", async () => {
      const generate = mock(async () => brand);
      const { pipeline, calls } = setup(
        { en: { vector: [["en-1", 0.9]] } },
        filterConfig(generate),
      );
      const { diagnostics } = await pipeline.searchWithDiagnostics("x", {
        ...OPTS,
        autoFilter: true,
      });
      expect(generate).toHaveBeenCalledTimes(1);
      expect(calls).toHaveLength(3);
      expect(calls.every((c) => c.attributeFilter !== undefined)).toBe(true);
      expect(diagnostics.retriedWithoutGeneratedFilter).toBe(false);
    });

    it("re-runs the whole chain without the filter when no language returned a row", async () => {
      const unfilteredOnly = (p: HybridSearchParams): Rows =>
        p.attributeFilter ? {} : { vector: [["ar-1", 0.9]] };
      const run = async (options: RagSearchOptions) => {
        const { pipeline, calls } = setup(
          { ar: unfilteredOnly },
          filterConfig(async () => brand),
        );
        const out = await pipeline.searchWithDiagnostics("x", { ...OPTS, ...options });
        return { ...out, languages: calls.map((c) => c.language) };
      };
      const retried = await run({ autoFilter: true });
      expect(ids(retried.results)).toEqual(["ar-1"]);
      expect(retried.languages).toEqual(["fr", "ar", "en", "fr", "ar"]);
      expect(retried.diagnostics.retriedWithoutGeneratedFilter).toBe(true);
      expect(retried.diagnostics.languageFallback?.steps).toHaveLength(2);

      const off = await run({ autoFilter: true, autoFilterRetryOnEmpty: false });
      expect(off.results).toEqual([]);
    });
  });

  describe("option validation", () => {
    const cases: Array<[string, RagSearchOptions, RegExp]> = [
      ["auto without fallbacks", { language: "auto" }, /requires `fallbackLanguages`/],
      ["auto without a detector", { ...OPTS, language: "auto" }, /languageDetector/],
      ["minMatch alone", { language: "en", minMatch: { vector: 0.5 } }, /only apply with/],
      ["no language", { ...OPTS, language: undefined }, /requires `language`/],
      ["languages too", { ...OPTS, languages: ["fr"] }, /cannot be combined/],
      ["no minMatch", { ...OPTS, minMatch: undefined }, /requires `minMatch`/],
      ["a blank fallback", { ...OPTS, fallbackLanguages: [""] }, /language codes/],
      ["auto as a fallback", { ...OPTS, fallbackLanguages: ["auto"] }, /language codes/],
      ["NaN", { ...OPTS, minMatch: { vector: Number.NaN } }, /minMatch.vector must be a finite/],
      ["reranker only", { ...OPTS, minMatch: { reranker: 0.5 } }, /`vector` or `keyword`/],
      [
        "a threshold on a disabled leg only",
        { ...OPTS, vectorWeight: 0, minMatch: { vector: 0.6 } },
        /`vector` or `keyword`/,
      ],
      ["the default vectorMinScore", { ...OPTS, vectorMinScore: 0.8 }, /vectorMinScore \(0.8\)/],
      [
        "a fallback threshold below the leg floor",
        { ...OPTS, fallbackMinMatch: { vector: 0.2 } },
        /fallbackMinMatch.vector/,
      ],
      [
        "a keyword threshold below the leg floor",
        { ...OPTS, minMatch: { keyword: 0.2 } },
        /keywordMinScore/,
      ],
    ];
    for (const [name, options, message] of cases) {
      it(`rejects ${name} before any embedding or database work`, async () => {
        const { pipeline, calls, embedQuery } = setup({});
        await expect(pipeline.search("x", options)).rejects.toThrow(message);
        expect(embedQuery).not.toHaveBeenCalled();
        expect(calls).toHaveLength(0);
      });
    }

    it("rejects auto with an empty fallback list", async () => {
      const { pipeline } = setup({}, { languageDetector: { detect: () => "en" } });
      await expect(
        pipeline.search("x", { ...OPTS, language: "auto", fallbackLanguages: [] }),
      ).rejects.toThrow(/at least one entry/);
    });

    it("rejects invalid deadlines", () => {
      expect(() => setup({}, { languageDetectionTimeoutMs: -1 })).toThrow(
        /languageDetectionTimeoutMs/,
      );
      expect(() => setup({}, { queryTranslationTimeoutMs: Number.NaN })).toThrow(
        /queryTranslationTimeoutMs/,
      );
    });
  });

  it("adds no fallback diagnostics to an ordinary search", async () => {
    const { pipeline } = setup({ fr: { vector: [["fr-1", 0.9]] } });
    const { diagnostics } = await pipeline.searchWithDiagnostics("x", { language: "fr" });
    expect("languageFallback" in diagnostics).toBe(false);
  });
});

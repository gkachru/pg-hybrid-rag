import { describe, expect, it } from "bun:test";
import { parseOptions } from "../src/config/parseOptions.js";
import type { ProviderRegistry } from "../src/config/registry.js";
import type { ProviderDefinition, ProviderKind } from "../src/config/types.js";
import { validateConfig } from "../src/config/validateConfig.js";
import { ConfigValidationError, UnknownProviderError } from "../src/errors.js";

function definition(
  parse: (o: Record<string, unknown>) => unknown,
  requiresConnection = false,
): ProviderDefinition<ProviderKind> {
  return {
    parse,
    requiresConnection,
    create: () => {
      throw new Error("validateConfig must not build providers");
    },
  };
}

const model = definition(
  (o) => parseOptions(o, { model: { type: "string", required: true } }),
  true,
);
const detector = definition((o) => o);

const FAKES: Record<string, ProviderDefinition<ProviderKind>> = {
  "chunker/built-in": definition((o) =>
    parseOptions(o, { tokenLimit: { type: "integer", min: 1 } }),
  ),
  "reranker/cohere-compatible": model,
  "filterModel/openai-compatible": model,
  "queryTranslator/openai-compatible": model,
  "fts/tsvector": definition((o) => parseOptions(o, {})),
  "languageDetector/eld": detector,
};

async function makeRegistry(): Promise<ProviderRegistry> {
  if (process.env.SUPERLITE_REAL === "1") {
    const { createDefaultRegistry } = await import("../src/config/registry.js");
    const real = createDefaultRegistry();
    real.register("languageDetector", "eld", detector as ProviderDefinition<"languageDetector">);
    return real;
  }
  return {
    get(kind: ProviderKind, type: string) {
      const found = FAKES[`${kind}/${type}`];
      if (!found) throw new UnknownProviderError(kind, type, []);
      return found;
    },
  } as unknown as ProviderRegistry;
}

const registry = await makeRegistry();

type Json = Record<string, unknown>;

function config(defaults: Json = {}, search: Json = {}): Json {
  return {
    schemaVersion: 1,
    store: "e5",
    index: { chunker: { type: "built-in", options: { tokenLimit: 512 } } },
    search: { ...search, defaults: { vectorMinScore: 0.4, ...defaults } },
  };
}

const reranker = { type: "cohere-compatible", connection: "gpu-1", options: { model: "m" } };
const filterModel = { type: "openai-compatible", connection: "gpu-1", options: { model: "m" } };
const languageDetector = { type: "eld" };

function issues(raw: unknown): Array<{ path: string; message: string }> {
  try {
    validateConfig(raw, registry);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigValidationError);
    return (err as ConfigValidationError).issues;
  }
  throw new Error("expected validateConfig to throw");
}

const paths = (raw: unknown) => issues(raw).map((i) => i.path);

describe("validateConfig: valid configs", () => {
  it("returns a deep copy of a valid config", () => {
    const raw = config();
    const out = validateConfig(raw, registry);
    expect(out as unknown).toEqual(raw);
    expect(out as unknown).not.toBe(raw);
    expect(out.index.chunker).not.toBe((raw.index as Json).chunker as never);
    expect(out.search.defaults).not.toBe((raw.search as Json).defaults as never);
  });

  it("accepts every field at once", () => {
    const raw = {
      ...config(
        {
          topK: 10,
          keywordMinScore: 0.3,
          vectorWeight: 0,
          keywordWeight: 1.5,
          ftsWeight: 1,
          rrfK: 60,
          fusion: "linear",
          fusionNormalizer: "l2",
          candidateMultiplier: 3,
          sourceTypes: ["faq"],
          autoFilter: true,
          autoFilterRetryOnEmpty: false,
          minRelevance: 0.5,
          language: "auto",
          fallbackLanguages: ["ar", "en"],
          minMatch: { vector: 0.5, keyword: 0.4, reranker: -1 },
          fallbackMinMatch: { vector: 0.45 },
          rerank: true,
          rerankCandidates: 30,
          rerankVectorGap: 0.075,
          rerankerMinRelativeScore: 0.01,
          rerankerMinAbsoluteScore: -3,
        },
        {
          reranker,
          filterModel,
          languageDetector,
          queryTranslator: filterModel,
          stopWords: false,
          synonyms: true,
          filterTimeoutMs: 0,
          languageDetectionTimeoutMs: 500,
          queryTranslationTimeoutMs: 1500,
        },
      ),
      database: {
        fts: { type: "tsvector" },
        ivfflatProbes: 10,
        ivfflatIterativeScan: "relaxed_order",
        ivfflatMaxProbes: 40,
      },
    };
    expect(validateConfig(raw, registry) as unknown).toEqual(raw);
  });
});

describe("validateConfig: combinations", () => {
  it("test_rerank_needs_reranker", () => {
    expect(paths(config({ rerank: true }))).toEqual(["search.defaults.rerank"]);
    expect(() => validateConfig(config({ rerank: true }, { reranker }), registry)).not.toThrow();
  });

  it("test_autoFilter_needs_filterModel", () => {
    expect(paths(config({ autoFilter: true }))).toEqual(["search.defaults.autoFilter"]);
    expect(() =>
      validateConfig(config({ autoFilter: true }, { filterModel }), registry),
    ).not.toThrow();
  });

  it("test_auto_language_needs_languageDetector", () => {
    expect(paths(config({ language: "auto" }))).toEqual(["search.defaults.language"]);
    const full = { language: "auto", fallbackLanguages: ["en"], minMatch: { vector: 0.5 } };
    expect(paths(config(full))).toEqual(["search.defaults.language"]);
    expect(() => validateConfig(config(full, { languageDetector }), registry)).not.toThrow();
  });

  it("test_fallbackLanguages_needs_minMatch", () => {
    expect(paths(config({ fallbackLanguages: ["en"] }))).toEqual(["search.defaults.minMatch"]);
  });

  it("test_fallbackLanguages_excludes_languages", () => {
    const raw = config({
      fallbackLanguages: ["en"],
      minMatch: { vector: 0.5 },
      languages: ["ar"],
    });
    expect(paths(raw)).toEqual(["search.defaults.languages"]);
  });

  it("test_requiresConnection_needs_connection", () => {
    const raw = config({}, { reranker: { type: "cohere-compatible", options: { model: "m" } } });
    expect(issues(raw)).toEqual([{ path: "search.reranker.connection", message: "is required" }]);
  });
});

describe("validateConfig: defaults search() would always refuse", () => {
  const refused = (defaults: Json, search: Json = {}) => issues(config(defaults, search));

  it("test_auto_without_fallbackLanguages", () => {
    const found = refused({ language: "auto" }, { languageDetector });
    expect(found.map((i) => i.path)).toEqual(["search.defaults"]);
    expect(found[0].message).toContain("requires `fallbackLanguages`");
  });

  it("test_minMatch_without_fallbackLanguages", () => {
    for (const key of ["minMatch", "fallbackMinMatch"]) {
      const found = refused({ [key]: { vector: 0.5 } });
      expect(found.map((i) => i.path)).toEqual(["search.defaults"]);
      expect(found[0].message).toContain("only apply with `fallbackLanguages`");
    }
  });

  it("test_vectorMinScore_above_minMatch_vector", () => {
    const found = refused({
      vectorMinScore: 0.6,
      language: "en",
      fallbackLanguages: ["ar"],
      minMatch: { vector: 0.5 },
    });
    expect(found.map((i) => i.path)).toEqual(["search.defaults"]);
    expect(found[0].message).toContain("must not exceed minMatch.vector");
  });

  it("test_fallback_without_saved_language_ok", () => {
    const raw = config({ fallbackLanguages: ["ar"], minMatch: { vector: 0.5 } });
    expect(() => validateConfig(raw, registry)).not.toThrow();
  });

  it("is still reported next to an unrelated problem", () => {
    expect(refused({ topK: 0, minMatch: { vector: 0.5 } }).map((i) => i.path)).toEqual([
      "search.defaults.topK",
      "search.defaults",
    ]);
  });
});

describe("validateConfig: limits", () => {
  const limited = (attributeLimits: unknown, filterLimits: unknown): Json => ({
    ...config({}, { filterLimits }),
    index: { chunker: { type: "built-in" }, attributeLimits },
  });

  it("test_limits_accepted", () => {
    const raw = limited(
      { maxAttributes: 100, maxValuesPerAttribute: 30, maxStringLength: 512 },
      { maxDepth: 8, maxConditions: 64, maxListSize: 100, maxStringLength: 512 },
    );
    expect(validateConfig(raw, registry) as unknown).toEqual(raw);
    expect(() => validateConfig(limited({}, { maxDepth: 1 }), registry)).not.toThrow();
  });

  it("test_bad_limits_reported", () => {
    const raw = limited(
      { maxAttributes: 0, maxValuesPerAttribute: 1.5, maxStringLength: "9", maxDepth: 1 },
      { maxDepth: -1, maxConditions: null, maxListSize: Number.NaN, maxStringLength: 0, x: 1 },
    );
    expect(paths(raw).sort()).toEqual(
      [
        "index.attributeLimits.maxAttributes",
        "index.attributeLimits.maxValuesPerAttribute",
        "index.attributeLimits.maxStringLength",
        "index.attributeLimits.maxDepth",
        "search.filterLimits.maxDepth",
        "search.filterLimits.maxConditions",
        "search.filterLimits.maxListSize",
        "search.filterLimits.maxStringLength",
        "search.filterLimits.x",
      ].sort(),
    );
    expect(paths(limited([], 5))).toEqual(["index.attributeLimits", "search.filterLimits"]);
  });
});

describe("validateConfig: problems", () => {
  it("requires vectorMinScore", () => {
    const raw = { ...config(), search: { defaults: {} } };
    expect(issues(raw)).toEqual([
      { path: "search.defaults.vectorMinScore", message: "is required" },
    ]);
  });

  it("requires the top-level fields", () => {
    expect(paths({})).toEqual(["schemaVersion", "store", "index", "search"]);
  });

  it("test_collects_all_issues", () => {
    const raw = {
      ...config({ topK: 0, rerank: true, fusion: "max" }, { stopWords: "yes" }),
      schemaVersion: 2,
      extra: 1,
      database: { ivfflatProbes: 1.5 },
    };
    expect(paths(raw).sort()).toEqual(
      [
        "schemaVersion",
        "extra",
        "database.ivfflatProbes",
        "search.stopWords",
        "search.defaults.topK",
        "search.defaults.fusion",
        "search.defaults.rerank",
      ].sort(),
    );
  });

  it("test_non_object_inputs: null, [] and a string throw ConfigValidationError", () => {
    for (const raw of [null, [], "x", 1, undefined]) {
      expect(issues(raw)).toEqual([{ path: "$", message: "must be an object" }]);
    }
  });

  it("rejects arrays where objects are expected", () => {
    const raw = {
      ...config({ minMatch: [] }, { reranker: [] }),
      database: [],
      index: [],
    };
    expect(paths(raw).sort()).toEqual(
      ["database", "index", "search.reranker", "search.defaults.minMatch"].sort(),
    );
  });

  it("rejects unknown keys at every level, including __proto__", () => {
    const raw = JSON.parse(`{
      "schemaVersion": 1, "store": "e5", "__proto__": {},
      "database": { "cjk": true },
      "index": { "x": 1, "chunker": { "type": "built-in", "y": 1 } },
      "search": {
        "z": 1,
        "defaults": {
          "vectorMinScore": 0.4, "__proto__": {}, "constructor": 1,
          "minMatch": { "w": 1 }
        }
      }
    }`);
    expect(paths(raw).sort()).toEqual(
      [
        "__proto__",
        "database.cjk",
        "index.x",
        "index.chunker.y",
        "search.z",
        "search.defaults.__proto__",
        "search.defaults.constructor",
        "search.defaults.minMatch.w",
      ].sort(),
    );
  });

  it("says that normalizer, sourceIds and filter cannot be saved", () => {
    const found = issues(config({ normalizer: {}, sourceIds: ["a"], filter: {} }));
    expect(found.map((i) => i.path)).toEqual([
      "search.defaults.normalizer",
      "search.defaults.sourceIds",
      "search.defaults.filter",
    ]);
    for (const issue of found) expect(issue.message).toContain("cannot be saved");
  });

  it("checks types and ranges of search defaults", () => {
    const bad: Json = {
      topK: 1.5,
      vectorMinScore: 2,
      keywordMinScore: -0.1,
      vectorWeight: -1,
      keywordWeight: "1",
      ftsWeight: Number.NaN,
      rrfK: -1,
      fusionNormalizer: "z",
      candidateMultiplier: 0,
      sourceTypes: "faq",
      languages: ["en,ar"],
      autoFilter: 1,
      autoFilterRetryOnEmpty: "no",
      minRelevance: 2,
      language: "",
      fallbackLanguages: ["auto"],
      minMatch: { vector: "0.5" },
      fallbackMinMatch: 1,
      rerank: "true",
      rerankCandidates: 0,
      rerankVectorGap: -0.1,
      rerankerMinRelativeScore: 1.1,
      rerankerMinAbsoluteScore: Number.POSITIVE_INFINITY,
    };
    const found = paths(config(bad));
    for (const key of Object.keys(bad)) {
      const prefix = `search.defaults.${key}`;
      expect(found.some((p) => p === prefix || p.startsWith(`${prefix}.`))).toBe(true);
    }
  });

  it("checks types and ranges of database and search settings", () => {
    const raw = {
      ...config({}, { synonyms: 1, filterTimeoutMs: -1, queryTranslationTimeoutMs: 3_000_000_000 }),
      store: "Bad-Name",
      database: { ivfflatIterativeScan: "strict", ivfflatMaxProbes: 0 },
    };
    expect(paths(raw).sort()).toEqual(
      [
        "store",
        "database.ivfflatIterativeScan",
        "database.ivfflatMaxProbes",
        "search.synonyms",
        "search.filterTimeoutMs",
        "search.queryTranslationTimeoutMs",
      ].sort(),
    );
  });

  it("turns an unknown provider type into an issue with its path", () => {
    const raw = config({}, { reranker: { type: "nope" } });
    const found = issues(raw);
    expect(found.map((i) => i.path)).toEqual(["search.reranker.type"]);
    expect(found[0].message).toContain('No reranker named "nope"');
  });

  it("turns a parse error into an issue naming the option", () => {
    const raw = config({}, { reranker: { ...reranker, options: { model: 5 } } });
    expect(paths(raw)).toEqual(["search.reranker.options.model"]);
  });

  it("reports every bad option of one provider", () => {
    const bad = { type: "cohere-compatible", connection: "gpu-1", options: { apiKey: "k", x: 1 } };
    expect(issues(config({}, { reranker: bad })).map((i) => i.path)).toEqual([
      "search.reranker.options.apiKey",
      "search.reranker.options.x",
      "search.reranker.options.model",
    ]);
  });

  it("judges explicit undefined defaults as search() does, by ignoring them", () => {
    const chain = { fallbackLanguages: ["ar"], minMatch: { vector: 0.5 } };
    expect(() => validateConfig(config({ ...chain, language: undefined }), registry)).not.toThrow();
    const tooLow = { ...chain, minMatch: { keyword: 0.2 }, keywordMinScore: undefined };
    expect(issues(config(tooLow)).map((i) => i.path)).toEqual(["search.defaults"]);
  });

  it("checks the shape of a provider ref", () => {
    const raw = {
      ...config(),
      index: { chunker: { type: "", connection: 1, options: [] } },
    };
    expect(paths(raw).sort()).toEqual(
      ["index.chunker.type", "index.chunker.connection", "index.chunker.options"].sort(),
    );
  });
});

describe("validateConfig: saved sizes and connection names", () => {
  it("bounds the search sizes", () => {
    const limits = { topK: 1000, candidateMultiplier: 100, rerankCandidates: 1000 };
    expect(() => validateConfig(config(limits), registry)).not.toThrow();
    for (const [key, max] of Object.entries(limits)) {
      expect(paths(config({ [key]: max + 1 }))).toEqual([`search.defaults.${key}`]);
    }
  });

  it("accepts only a plain connection name", () => {
    const named = (connection: string) => config({}, { reranker: { ...reranker, connection } });
    for (const good of ["gpu-1", "A.b_c", "a".repeat(64)]) {
      expect(() => validateConfig(named(good), registry)).not.toThrow();
    }
    for (const bad of ["../../prod/db-admin", "-a", "a b", "a".repeat(65), ""]) {
      expect(paths(named(bad))).toEqual(["search.reranker.connection"]);
    }
  });

  it("reports a custom parse error at options, whatever its text says", () => {
    const failing = {
      get: () => ({
        parse: () => {
          throw new Error('option "model" is odd');
        },
      }),
    } as unknown as ProviderRegistry;
    const raw = { ...config(), index: { chunker: { type: "x" } } };
    expect(() => validateConfig(raw, failing)).toThrow(
      expect.objectContaining({
        issues: [{ path: "index.chunker.options", message: 'option "model" is odd' }],
      }),
    );
  });
});

describe("validateConfig: IVFFlat settings", () => {
  const load = (database: Json) => validateConfig({ ...config(), database }, registry);
  const refused = (database: Json) => paths({ ...config(), database });

  it("test_probes_capped", () => {
    for (const key of ["ivfflatProbes", "ivfflatMaxProbes"]) {
      expect(() => load({ [key]: 32768 })).not.toThrow();
      expect(refused({ [key]: 32769 })).toEqual([`database.${key}`]);
    }
  });

  it("test_derived_max_probes_capped", () => {
    const iterative = { ivfflatIterativeScan: "relaxed_order" };
    expect(() => load({ ...iterative, ivfflatProbes: 8192 })).not.toThrow();
    expect(refused({ ...iterative, ivfflatProbes: 8193 })).toEqual(["database.ivfflatProbes"]);
    expect(refused({ ...iterative, ivfflatProbes: 32769 })).toEqual(["database.ivfflatProbes"]);
    // Not derived: an explicit maximum, or no iterative scan.
    expect(() =>
      load({ ...iterative, ivfflatProbes: 32768, ivfflatMaxProbes: 32768 }),
    ).not.toThrow();
    expect(() => load({ ivfflatIterativeScan: "off", ivfflatProbes: 32768 })).not.toThrow();
  });

  it("test_probes_positive_integer", () => {
    for (const key of ["ivfflatProbes", "ivfflatMaxProbes"]) {
      expect(() => load({ [key]: 1 })).not.toThrow();
      expect(refused({ [key]: 0 })).toEqual([`database.${key}`]);
      expect(refused({ [key]: 1.5 })).toEqual([`database.${key}`]);
    }
  });

  it("test_iterative_scan_mode", () => {
    for (const mode of ["off", "relaxed_order"]) {
      expect(() => load({ ivfflatIterativeScan: mode })).not.toThrow();
    }
    expect(refused({ ivfflatIterativeScan: "strict_order" })).toEqual([
      "database.ivfflatIterativeScan",
    ]);
  });
});

import { assertTimeoutMs } from "../deadline.js";
import { ConfigValidationError } from "../errors.js";
import {
  AUTO_LANGUAGE,
  assertLanguageFallbackOptions,
  type LanguageFallbackOptions,
} from "../languageFallback.js";
import { DEFAULTS } from "../RagPipeline.js";
import { STORE_NAME_PATTERN } from "../stores/storeDdl.js";
import type { AttributeLimits, FilterLimits } from "../types.js";
import { checkProviderRef, isPlainObject, optionProblems, type RefProblem } from "./providerRef.js";
import type { ProviderRegistry } from "./registry.js";
import type {
  PipelineConfig,
  ProviderKind,
  ProviderRef,
  SearchDefaults,
  StoreRecord,
} from "./types.js";

type Report = (path: string, message: string) => void;
type Check = (value: unknown, path: string, report: Report) => void;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** An object whose keys are all in `checks`. Absent and `undefined` keys are skipped. */
function object(checks: Record<string, Check>, required: readonly string[] = []): Check {
  return (value, path, report) => {
    if (!isPlainObject(value)) return report(path || "$", "must be an object");
    const at = (key: string) => (path ? `${path}.${key}` : key);
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(checks, key)) report(at(key), "unknown key");
    }
    for (const [key, check] of Object.entries(checks)) {
      const field = Object.hasOwn(value, key) ? value[key] : undefined;
      if (field !== undefined) check(field, at(key), report);
      else if (required.includes(key)) report(at(key), "is required");
    }
  };
}

function when(ok: (value: unknown) => boolean, message: string): Check {
  return (value, path, report) => {
    if (!ok(value)) report(path, message);
  };
}

function number(min = -Infinity, max = Infinity): Check {
  const range =
    min === -Infinity ? "" : max === Infinity ? ` >= ${min}` : ` between ${min} and ${max}`;
  return when(
    (v) => Number.isFinite(v) && (v as number) >= min && (v as number) <= max,
    `must be a finite number${range}`,
  );
}

const positiveInteger = when(
  (v) => Number.isInteger(v) && (v as number) > 0,
  "must be a positive integer",
);
function positiveIntegerUpTo(max: number): Check {
  return when(
    (v) => Number.isInteger(v) && (v as number) > 0 && (v as number) <= max,
    `must be a positive integer no greater than ${max}`,
  );
}

/** pgvector refuses `ivfflat.probes` and `ivfflat.max_probes` above this. */
const MAX_IVFFLAT_PROBES = 32768;
const probes = positiveIntegerUpTo(MAX_IVFFLAT_PROBES);
const boolean = when((v) => typeof v === "boolean", "must be a boolean");

function oneOf(...values: readonly unknown[]): Check {
  return when((v) => values.includes(v), `must be one of: ${values.join(", ")}`);
}

/** Filter values are joined on "," in SQL, so a comma inside one is rejected. */
function isName(value: unknown): value is string {
  return typeof value === "string" && value !== "" && !value.includes(",");
}

const name = when(isName, "must be a non-empty string without a comma");
const names = when(
  (v) => Array.isArray(v) && v.every(isName),
  "must be an array of non-empty strings without commas",
);
const fallbackNames = when(
  (v) => Array.isArray(v) && v.every((c) => isName(c) && c !== AUTO_LANGUAGE),
  "must be an array of language codes",
);
const timeout: Check = (value, path, report) => {
  if (typeof value !== "number") return report(path, "must be a number");
  try {
    assertTimeoutMs(path, value);
  } catch (err) {
    report(path, errorMessage(err));
  }
};

const notSaved = when(() => false, "cannot be saved in a config; pass it on each search call");

const thresholds = object({ vector: number(), keyword: number(), reranker: number() });

const DEFAULT_CHECKS: Record<keyof SearchDefaults, Check> = {
  // A saved config is data, so the sizes it sets are bounded; a call's own options are not.
  topK: positiveIntegerUpTo(1000),
  vectorMinScore: number(-1, 1),
  keywordMinScore: number(0, 1),
  vectorWeight: number(0),
  keywordWeight: number(0),
  ftsWeight: number(0),
  rrfK: number(0),
  fusion: oneOf("rrf", "linear"),
  fusionNormalizer: oneOf("minmax", "l2"),
  candidateMultiplier: positiveIntegerUpTo(100),
  sourceTypes: names,
  languages: names,
  autoFilter: boolean,
  autoFilterRetryOnEmpty: boolean,
  minRelevance: number(0, 1),
  fallbackLanguages: fallbackNames,
  minMatch: thresholds,
  fallbackMinMatch: thresholds,
  language: name,
  rerank: boolean,
  rerankCandidates: positiveIntegerUpTo(1000),
  rerankVectorGap: number(0),
  rerankerMinRelativeScore: number(0, 1),
  rerankerMinAbsoluteScore: number(),
};

const attributeLimits = object({
  maxAttributes: positiveInteger,
  maxValuesPerAttribute: positiveInteger,
  maxStringLength: positiveInteger,
} satisfies Record<keyof AttributeLimits, Check>);

const filterLimits = object({
  maxDepth: positiveInteger,
  maxConditions: positiveInteger,
  maxListSize: positiveInteger,
  maxStringLength: positiveInteger,
} satisfies Record<keyof FilterLimits, Check>);

function provider(registry: ProviderRegistry, kind: ProviderKind): Check {
  return (value, path, report) => {
    for (const problem of checkProviderRef(registry, kind, value)) {
      report(problem.path ? `${path}.${problem.path}` : path, problem.message);
    }
  };
}

function configCheck(registry: ProviderRegistry): Check {
  const database = object({
    fts: provider(registry, "fts"),
    ivfflatProbes: probes,
    ivfflatIterativeScan: oneOf("off", "relaxed_order"),
    ivfflatMaxProbes: probes,
  });
  const index = object({ chunker: provider(registry, "chunker"), attributeLimits }, ["chunker"]);
  const search = object(
    {
      reranker: provider(registry, "reranker"),
      filterModel: provider(registry, "filterModel"),
      languageDetector: provider(registry, "languageDetector"),
      queryTranslator: provider(registry, "queryTranslator"),
      stopWords: boolean,
      synonyms: boolean,
      filterTimeoutMs: timeout,
      filterLimits,
      languageDetectionTimeoutMs: timeout,
      queryTranslationTimeoutMs: timeout,
      defaults: object(
        { ...DEFAULT_CHECKS, normalizer: notSaved, sourceIds: notSaved, filter: notSaved },
        ["vectorMinScore"],
      ),
    },
    ["defaults"],
  );
  return object(
    {
      schemaVersion: oneOf(1),
      store: when(
        (v) => typeof v === "string" && STORE_NAME_PATTERN.test(v),
        `must be a store name matching ${STORE_NAME_PATTERN}`,
      ),
      database,
      index,
      search,
    },
    ["schemaVersion", "store", "index", "search"],
  );
}

/** An iterative scan without `ivfflatMaxProbes` sends 4x the probes as `ivfflat.max_probes`. */
function checkDerivedMaxProbes(raw: unknown, report: Report): void {
  if (!isPlainObject(raw) || !isPlainObject(raw.database)) return;
  const { ivfflatProbes, ivfflatIterativeScan, ivfflatMaxProbes } = raw.database;
  const limit = MAX_IVFFLAT_PROBES / 4;
  if (
    ivfflatIterativeScan === "relaxed_order" &&
    ivfflatMaxProbes === undefined &&
    typeof ivfflatProbes === "number" &&
    ivfflatProbes > limit &&
    ivfflatProbes <= MAX_IVFFLAT_PROBES
  ) {
    report(
      "database.ivfflatProbes",
      `must be no greater than ${limit} with an iterative scan unless ivfflatMaxProbes is set`,
    );
  }
}

/** Rules that span fields: a setting that needs a provider or another setting. */
function checkCombinations(raw: unknown, report: Report): void {
  if (!isPlainObject(raw) || !isPlainObject(raw.search)) return;
  const search = raw.search;
  const defaults = search.defaults;
  if (!isPlainObject(defaults)) return;
  const at = (key: string) => `search.defaults.${key}`;

  if (defaults.rerank === true && search.reranker === undefined) {
    report(at("rerank"), "needs search.reranker");
  }
  if (defaults.autoFilter === true && search.filterModel === undefined) {
    report(at("autoFilter"), "needs search.filterModel");
  }
  if (defaults.language === AUTO_LANGUAGE && search.languageDetector === undefined) {
    report(at("language"), '"auto" needs search.languageDetector');
  }
  if (defaults.fallbackLanguages !== undefined) {
    if (defaults.minMatch === undefined) {
      report(at("minMatch"), "is required with fallbackLanguages");
    }
    if (defaults.languages !== undefined) {
      report(at("languages"), "cannot be combined with fallbackLanguages");
    }
  }
}

/** Fields whose own issue makes the fallback check redundant or meaningless. */
const FALLBACK_FIELDS =
  /^search\.defaults\.(language|languages|fallbackLanguages|minMatch|fallbackMinMatch|vectorMinScore|keywordMinScore|vectorWeight|keywordWeight)(\.|$)/;

/** Reject saved language fallback settings that a plain `search()` would always refuse. */
function checkLanguageFallback(
  raw: unknown,
  issues: ReadonlyArray<{ path: string }>,
  report: Report,
): void {
  if (!isPlainObject(raw) || !isPlainObject(raw.search) || !isPlainObject(raw.search.defaults))
    return;
  const { languageDetector } = raw.search;
  // `search()` ignores undefined options, so an explicit `undefined` must not hide a default.
  const defaults = Object.fromEntries(
    Object.entries(raw.search.defaults).filter(([, value]) => value !== undefined),
  );
  const saved =
    defaults.fallbackLanguages !== undefined ||
    defaults.minMatch !== undefined ||
    defaults.fallbackMinMatch !== undefined ||
    defaults.language === AUTO_LANGUAGE;
  if (!saved || issues.some((issue) => FALLBACK_FIELDS.test(issue.path))) return;
  try {
    assertLanguageFallbackOptions(
      // The query language is normally passed per search; "en" stands in for it when not saved.
      { ...DEFAULTS, language: "en", ...defaults } as LanguageFallbackOptions,
      languageDetector !== undefined,
    );
  } catch (err) {
    report("search.defaults", errorMessage(err));
  }
}

/**
 * Check a pipeline config read from JSON, without building any provider. Returns a deep copy.
 * Throws `ConfigValidationError` listing every problem.
 */
export function validateConfig(raw: unknown, registry: ProviderRegistry): PipelineConfig {
  const issues: Array<{ path: string; message: string }> = [];
  const report: Report = (path, message) => {
    issues.push({ path, message });
  };
  configCheck(registry)(raw, "", report);
  checkCombinations(raw, report);
  checkDerivedMaxProbes(raw, report);
  checkLanguageFallback(raw, issues, report);
  if (issues.length > 0) throw new ConfigValidationError(issues);
  return structuredClone(raw) as PipelineConfig;
}

/** Every provider ref a config holds, with its kind and place. */
export function configProviders(
  config: PipelineConfig,
): Array<{ kind: ProviderKind; ref: ProviderRef; path: string }> {
  const { database, index, search } = config;
  const refs: Array<[ProviderKind, ProviderRef | undefined, string]> = [
    ["fts", database?.fts, "database.fts"],
    ["chunker", index.chunker, "index.chunker"],
    ["reranker", search.reranker, "search.reranker"],
    ["filterModel", search.filterModel, "search.filterModel"],
    ["languageDetector", search.languageDetector, "search.languageDetector"],
    ["queryTranslator", search.queryTranslator, "search.queryTranslator"],
  ];
  return refs.flatMap(([kind, ref, path]) => (ref ? [{ kind, ref, path }] : []));
}

/** The providers' own rules that depend on the store. Takes a config `validateConfig` accepted. */
export function checkStoreRules(
  config: PipelineConfig,
  registry: ProviderRegistry,
  store: StoreRecord,
): void {
  const context = { segmenter: store.providers.segmenter !== undefined };
  const issues: RefProblem[] = [];
  for (const { kind, ref, path } of configProviders(config)) {
    const definition = registry.get(kind, ref.type);
    if (!definition.check) continue;
    try {
      definition.check(definition.parse(structuredClone(ref.options ?? {})), context);
    } catch (err) {
      for (const problem of optionProblems(err)) {
        issues.push({ path: `${path}.${problem.path}`, message: problem.message });
      }
    }
  }
  if (issues.length > 0) throw new ConfigValidationError(issues);
}

import { CJK_LANGUAGES, FTS_STEMMING_GROUPS } from "./recommend.js";
import type { MatchThresholds, RagResult } from "./types.js";

/** `RagSearchOptions.language` value that asks the pipeline to detect the query language. */
export const AUTO_LANGUAGE = "auto";

/** One language's search within a fallback chain. */
export interface LanguageStep {
  /** Code used for stemming, normalization, segmentation and index routing. */
  language: string;
  /** Document language codes this step searches. */
  languages: string[];
  /** True when the step's language differs from the query's, or the query's is unknown. */
  crossLanguage: boolean;
}

/** The search options that the fallback chain reads. */
export interface LanguageFallbackOptions {
  language?: string;
  languages?: string[];
  fallbackLanguages?: string[];
  minMatch?: MatchThresholds;
  fallbackMinMatch?: MatchThresholds;
  vectorMinScore: number;
  keywordMinScore: number;
  vectorWeight: number;
  keywordWeight: number;
}

const KNOWN_CODES: readonly string[] = [
  ...FTS_STEMMING_GROUPS.flatMap((g) => g.languages),
  ...CJK_LANGUAGES,
];

function baseCode(language: string): string {
  return language.split(/[-_]/)[0].toLowerCase();
}

/**
 * Document codes to search for `code`, grouped so that every group is stemmed and routed one way.
 * The database and adapter match codes exactly, so:
 *  - a base code covers its known variants: "es" → [[es, es-ES, es-MX]]
 *  - a known regional code covers itself and its base: "en-US" → [[en-US, en]]
 *  - an unknown regional code is processed differently from its base, so the base is a separate
 *    group: "pt-BR" → [[pt-BR], [pt, pt-PT]] ("simple" config, then "portuguese")
 */
export function codeGroups(code: string): string[][] {
  const base = baseCode(code);
  const family = [base, ...KNOWN_CODES.filter((c) => c !== base && baseCode(c) === base)];
  if (code === base) return [family];
  if (KNOWN_CODES.includes(code) || !KNOWN_CODES.includes(base)) return [[code, base]];
  return [[code], family];
}

/** Ordered steps: the query's language (when known), then each fallback. No code is searched twice. */
export function buildLanguageSteps(
  queryLanguage: string | null,
  fallbackLanguages: string[],
): LanguageStep[] {
  const queryBase = queryLanguage === null ? null : baseCode(queryLanguage);
  const codes = queryLanguage === null ? fallbackLanguages : [queryLanguage, ...fallbackLanguages];
  const seen = new Set<string>();
  const steps: LanguageStep[] = [];
  for (const group of codes.flatMap(codeGroups)) {
    const languages = group.filter((c) => !seen.has(c));
    if (languages.length === 0) continue;
    for (const c of languages) seen.add(c);
    const language = languages[0];
    steps.push({ language, languages, crossLanguage: baseCode(language) !== queryBase });
  }
  return steps;
}

/** The code a detector returned, or null when it is unusable or means "undetermined". */
export function usableDetectedCode(detected: unknown): string | null {
  if (typeof detected !== "string") return null;
  const code = detected.trim();
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(code)) return null;
  return code === AUTO_LANGUAGE || code === "und" ? null : code;
}

/** Thresholds for one step. `fallbackMinMatch` overrides `minMatch` field by field. */
export function thresholdsFor(
  opts: Pick<LanguageFallbackOptions, "minMatch" | "fallbackMinMatch">,
  crossLanguage: boolean,
): MatchThresholds {
  const merged: MatchThresholds = { ...opts.minMatch };
  if (!crossLanguage) return merged;
  for (const field of ["vector", "keyword", "reranker"] as const) {
    const value = opts.fallbackMinMatch?.[field];
    if (value !== undefined) merged[field] = value;
  }
  return merged;
}

/** Whether a result's raw vector or keyword score reaches its threshold. */
export function passesLegThresholds(result: RagResult, thresholds: MatchThresholds): boolean {
  const reaches = (score: number | undefined, min: number | undefined) =>
    score !== undefined && min !== undefined && score >= min;
  return (
    reaches(result.legScores?.vector, thresholds.vector) ||
    reaches(result.legScores?.keyword, thresholds.keyword)
  );
}

/**
 * Fail fast on option combinations the chain cannot honor. Returns true when `fallbackLanguages`
 * is set, i.e. the search runs as a chain.
 */
export function assertLanguageFallbackOptions(
  opts: LanguageFallbackOptions,
  hasDetector: boolean,
): boolean {
  const { fallbackLanguages, minMatch, fallbackMinMatch } = opts;
  if (fallbackLanguages === undefined) {
    if (opts.language === AUTO_LANGUAGE) {
      throw new Error('language: "auto" requires `fallbackLanguages`.');
    }
    if (minMatch !== undefined || fallbackMinMatch !== undefined) {
      throw new Error("minMatch and fallbackMinMatch only apply with `fallbackLanguages`.");
    }
    return false;
  }

  if (!opts.language) {
    throw new Error(
      'fallbackLanguages requires `language`: the query\'s language code, or "auto" to detect it.',
    );
  }
  if (opts.languages !== undefined) {
    throw new Error(
      "fallbackLanguages cannot be combined with `languages`: the chain sets the language filter.",
    );
  }
  for (const code of fallbackLanguages) {
    if (typeof code !== "string" || !code || code === AUTO_LANGUAGE || code.includes(",")) {
      throw new Error(
        `fallbackLanguages entries must be language codes (got ${JSON.stringify(code)})`,
      );
    }
  }
  if (opts.language === AUTO_LANGUAGE) {
    if (!hasDetector) {
      throw new Error('language: "auto" requires a `languageDetector` on the RagPipeline config.');
    }
    if (fallbackLanguages.length === 0) {
      throw new Error(
        'language: "auto" requires at least one entry in `fallbackLanguages`, used when the language is unclear.',
      );
    }
  }

  if (minMatch === undefined) {
    throw new Error(
      "fallbackLanguages requires `minMatch`: without a threshold the first language almost always " +
        "returns something and the chain never moves on.",
    );
  }
  for (const [name, thresholds] of [
    ["minMatch", minMatch],
    ["fallbackMinMatch", fallbackMinMatch ?? {}],
  ] as const) {
    for (const [field, value] of Object.entries(thresholds)) {
      if (value !== undefined && !Number.isFinite(value)) {
        throw new Error(`${name}.${field} must be a finite number (got ${String(value)})`);
      }
    }
  }
  for (const crossLanguage of [false, true]) {
    const name = crossLanguage ? "fallbackMinMatch" : "minMatch";
    const t = thresholdsFor(opts, crossLanguage);
    const vector = opts.vectorWeight === 0 ? undefined : t.vector;
    const keyword = opts.keywordWeight === 0 ? undefined : t.keyword;
    // Needed even with a reranker threshold: they decide when reranking is off or fails.
    if (vector === undefined && keyword === undefined) {
      throw new Error(
        `${name} needs a \`vector\` or \`keyword\` threshold for an enabled leg; it decides when reranking is off or fails.`,
      );
    }
    // A leg floor above the threshold would silently replace it.
    if (vector !== undefined && opts.vectorMinScore > vector) {
      throw new Error(
        `vectorMinScore (${opts.vectorMinScore}) must not exceed ${name}.vector (${vector}); lower vectorMinScore (default 0.8).`,
      );
    }
    if (keyword !== undefined && opts.keywordMinScore > keyword) {
      throw new Error(
        `keywordMinScore (${opts.keywordMinScore}) must not exceed ${name}.keyword (${keyword}); lower keywordMinScore (default 0.35).`,
      );
    }
  }
  return true;
}

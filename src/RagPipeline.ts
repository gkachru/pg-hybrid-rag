import { assertTimeoutMs, withDeadline } from "./deadline.js";
import { AttributeFiltersUnsupportedError } from "./errors.js";
import type {
  EmbeddingProvider,
  FilterModelProvider,
  LanguageDetector,
  MetadataCatalogProvider,
  Normalizer,
  QueryTranslator,
  RagDatabase,
  RagLogger,
  RagSpan,
  RagTracer,
  RerankerProvider,
  Segmenter,
  StopWordsProvider,
  SynonymProvider,
} from "./interfaces.js";
import {
  AUTO_LANGUAGE,
  assertLanguageFallbackOptions,
  buildLanguageSteps,
  passesLegThresholds,
  thresholdsFor,
  usableDetectedCode,
} from "./languageFallback.js";
import { applyLinearFusion } from "./linearFusion.js";
import {
  assertValidFilter,
  type ValidatedFilter,
  validateFilter,
} from "./metadata/filterSchema.js";
import { findNearDuplicates } from "./nearDuplicates.js";
import { stripTrailingPunctuation } from "./punctuation.js";
import { assertRerankVectorGap, splitByVectorGap } from "./rerankGap.js";
import { restoreLegStats } from "./rerankPutBack.js";
import { applyRRF } from "./rrf.js";
import { copySearchDefaults, mergeSearchOptions } from "./searchDefaults.js";
import { removeStopWords } from "./stopWords.js";
import type {
  FilterLimits,
  LanguageFallbackDiagnostics,
  LanguageStepDiagnostics,
  MatchThresholds,
  NearDuplicate,
  NearDuplicateOptions,
  RagResult,
  RagSearchOptions,
  SearchDiagnostics,
  SearchLeg,
  SimilarToOptions,
  SourceReference,
  SynonymLookup,
  VectorQueryDeps,
  VectorReference,
  VectorSearchOptions,
} from "./types.js";
import { searchByVector, similarTo } from "./vectorQueries.js";

export const DEFAULTS = {
  topK: 5,
  vectorMinScore: 0.8,
  keywordMinScore: 0.35,
  vectorWeight: 1,
  keywordWeight: 1,
  ftsWeight: 1,
  rrfK: 60,
  candidateMultiplier: 2,
  rerank: false,
  rerankerMinRelativeScore: 0.01,
  rerankerMinAbsoluteScore: 0,
  fusion: "rrf",
  fusionNormalizer: "minmax",
  autoFilter: false,
  autoFilterRetryOnEmpty: true,
} satisfies Omit<
  Required<RagSearchOptions>,
  | "sourceTypes"
  | "sourceIds"
  | "languages"
  | "minRelevance"
  | "language"
  | "normalizer"
  | "rerankCandidates"
  | "rerankVectorGap"
  | "filter"
  | "fallbackLanguages"
  | "minMatch"
  | "fallbackMinMatch"
>;

const noopSpan: RagSpan = {
  setAttribute: () => {},
  end: () => {},
};

const noopTracer: RagTracer = {
  startActiveSpan: async <T>(_name: string, fn: (span: RagSpan) => Promise<T>) => fn(noopSpan),
};

const noopLogger: RagLogger = {
  info: () => {},
  warn: () => {},
};

export interface RagPipelineConfig {
  tenantId: string;
  db: RagDatabase;
  embedder: EmbeddingProvider;
  /** Lexical normalizer applied to the keyword/FTS query (not the embedding). */
  normalizer?: Normalizer;
  /** Lexical word segmenter applied to the keyword/FTS query (not the embedding). */
  segmenter?: Segmenter;
  stopWords?: StopWordsProvider;
  synonyms?: SynonymProvider;
  reranker?: RerankerProvider;
  logger?: RagLogger;
  tracer?: RagTracer;
  /** Derives a metadata filter from the query when `autoFilter` is set. */
  filterModel?: FilterModelProvider;
  /** Tenant catalog; required with `filterModel` for `autoFilter`. */
  metadataCatalog?: MetadataCatalogProvider;
  /**
   * Total deadline in ms for deriving a generated filter (catalog `describe()` plus the model
   * call, together). On expiry the model's `ctx.signal` is aborted, the generated filter is
   * dropped (`generatedFilterStatus: "error"`) and the search continues without it.
   * Default 3000; `0` disables the deadline.
   */
  filterTimeoutMs?: number;
  /**
   * Overrides for the filter validation limits (defaults: DEFAULT_FILTER_LIMITS), applied to both
   * the explicit `filter` and a generated filter.
   */
  filterLimits?: Partial<FilterLimits>;
  /** Detects the query language for searches with `language: "auto"`. */
  languageDetector?: LanguageDetector;
  /** Deadline in ms for `languageDetector`; on expiry the language is unknown. Default 500; `0` disables. */
  languageDetectionTimeoutMs?: number;
  /**
   * Translates the query for each `fallbackLanguages` step in another language. Without it those
   * steps search with the original query. Adds a translation and an embedding call per such step.
   */
  queryTranslator?: QueryTranslator;
  /** Deadline in ms per `queryTranslator` call; on expiry the original query is used. Default 1500; `0` disables. */
  queryTranslationTimeoutMs?: number;
  /**
   * Options applied to every `search` / `searchWithDiagnostics` call; a call's own options win
   * (see `mergeSearchOptions`). Copied at construction. The vector-only calls (`searchByVector`,
   * `similarTo`, `findNearDuplicates`) do not use them.
   */
  searchDefaults?: Partial<RagSearchOptions>;
}

type ResolvedOptions = RagSearchOptions & Required<Pick<RagSearchOptions, keyof typeof DEFAULTS>>;

interface GeneratedFilter {
  raw: unknown | null;
  filter: ValidatedFilter | null;
  status: "none" | "applied" | "invalid" | "error";
  errors?: string[];
}

/** Inputs loaded once per search and shared by every language it tries. */
interface SearchContext {
  opts: ResolvedOptions;
  explicitFilter?: ValidatedFilter;
  stopWords: Set<string>;
  /** Memoized by text. */
  embed(text: string): Promise<number[]>;
  /** Memoized. */
  loadSynonyms(): Promise<SynonymLookup>;
  /** Memoized; null when `autoFilter` is off. */
  generateFilter(language: string): Promise<GeneratedFilter | null>;
}

/** One pass over the three legs, in one query language. */
interface LanguagePass {
  query: string;
  /** Language `query` is written in, for the per-search `normalizer`. */
  textLanguage: string;
  /** Language used for stemming, lexical normalization, segmentation and index routing. */
  language: string;
  /** Document languages to search; all when absent. */
  languages?: string[];
  /** When set, only results that reach a threshold are returned. */
  thresholds?: MatchThresholds;
  ignoreGeneratedFilter?: boolean;
  /** Re-run without the generated filter when every leg is empty. */
  retryWithoutGeneratedFilter?: boolean;
}

interface LanguagePassOutcome {
  results: RagResult[];
  generated: GeneratedFilter | null;
  retried: boolean;
  /** True when no leg returned a row. */
  empty: boolean;
  topScores: MatchThresholds;
}

function maxScore(rows: Array<{ score?: number }>): number | undefined {
  let max: number | undefined;
  for (const { score } of rows) {
    if (score !== undefined && Number.isFinite(score) && (max === undefined || score > max)) {
      max = score;
    }
  }
  return max;
}

export class RagPipeline {
  private tenantId: string;
  private db: RagDatabase;
  private embedder: EmbeddingProvider;
  private normalizer?: Normalizer;
  private segmenter?: Segmenter;
  private stopWords?: StopWordsProvider;
  private synonyms?: SynonymProvider;
  private reranker?: RerankerProvider;
  private logger: RagLogger;
  private tracer: RagTracer;
  private filterModel?: FilterModelProvider;
  private metadataCatalog?: MetadataCatalogProvider;
  private filterTimeoutMs: number;
  private filterLimits?: Partial<FilterLimits>;
  private languageDetector?: LanguageDetector;
  private languageDetectionTimeoutMs: number;
  private queryTranslator?: QueryTranslator;
  private queryTranslationTimeoutMs: number;
  private searchDefaults?: Partial<RagSearchOptions>;

  constructor(config: RagPipelineConfig) {
    this.tenantId = config.tenantId;
    this.db = config.db;
    this.embedder = config.embedder;
    this.normalizer = config.normalizer;
    this.segmenter = config.segmenter;
    this.stopWords = config.stopWords;
    this.synonyms = config.synonyms;
    this.reranker = config.reranker;
    this.logger = config.logger ?? noopLogger;
    this.tracer = config.tracer ?? noopTracer;
    this.filterModel = config.filterModel;
    this.metadataCatalog = config.metadataCatalog;
    this.filterTimeoutMs = config.filterTimeoutMs ?? 3000;
    this.filterLimits = config.filterLimits;
    this.languageDetector = config.languageDetector;
    this.languageDetectionTimeoutMs = config.languageDetectionTimeoutMs ?? 500;
    this.queryTranslator = config.queryTranslator;
    this.queryTranslationTimeoutMs = config.queryTranslationTimeoutMs ?? 1500;
    this.searchDefaults = copySearchDefaults(config.searchDefaults);
    // An unset/NaN limit would make every comparison false and silently disable that limit.
    for (const [name, value] of Object.entries(config.filterLimits ?? {})) {
      if (!(Number.isInteger(value) && (value as number) > 0)) {
        throw new Error(`filterLimits.${name} must be a positive integer (got ${String(value)})`);
      }
    }
    assertTimeoutMs("filterTimeoutMs", this.filterTimeoutMs);
    assertTimeoutMs("languageDetectionTimeoutMs", this.languageDetectionTimeoutMs);
    assertTimeoutMs("queryTranslationTimeoutMs", this.queryTranslationTimeoutMs);
  }

  private vectorDeps(): VectorQueryDeps {
    return {
      tenantId: this.tenantId,
      db: this.db,
      logger: this.logger,
      filterLimits: this.filterLimits,
    };
  }

  /** Vector-only search with a caller-supplied embedding (no query embedding, no lexical legs). */
  async searchByVector(vector: number[], options?: VectorSearchOptions): Promise<RagResult[]> {
    return searchByVector(this.vectorDeps(), vector, options);
  }

  /** Chunks most similar to an already-indexed chunk/source. */
  async similarTo(ref: SourceReference, options?: SimilarToOptions): Promise<RagResult[]> {
    return similarTo(this.vectorDeps(), ref, options);
  }

  /** Near-duplicate pairs for a vector or an indexed source. */
  async findNearDuplicates(
    ref: VectorReference,
    options: NearDuplicateOptions,
  ): Promise<NearDuplicate[]> {
    return findNearDuplicates(this.vectorDeps(), ref, options);
  }

  async search(query: string, options: RagSearchOptions = {}): Promise<RagResult[]> {
    return (await this.searchWithDiagnostics(query, options)).results;
  }

  /** Ask the filter model for a filter and validate it against the tenant catalog. Never throws. */
  private async generateFilter(query: string, language: string): Promise<GeneratedFilter> {
    let raw: unknown = null;
    try {
      const catalog = await withDeadline(
        "Filter generation",
        this.filterTimeoutMs,
        async (signal) => {
          const described = await (this.metadataCatalog as MetadataCatalogProvider).describe(
            this.tenantId,
          );
          raw = await (this.filterModel as FilterModelProvider).generateFilter(query, described, {
            tenantId: this.tenantId,
            language,
            signal,
          });
          return described;
        },
      );
      if (raw === null || raw === undefined) return { raw: null, filter: null, status: "none" };
      const v = validateFilter(raw, {
        limits: this.filterLimits,
        catalog,
        rejectUnknownKeys: true,
        enforceAllowedValues: true,
      });
      if (!v.ok) {
        this.logger.warn(
          { tenantId: this.tenantId, status: "invalid", errors: v.errors },
          "Generated metadata filter failed validation; dropped",
        );
        return { raw, filter: null, status: "invalid", errors: v.errors };
      }
      return { raw, filter: v.filter, status: "applied" };
    } catch (err) {
      const message = String(err);
      this.logger.warn(
        { tenantId: this.tenantId, status: "error", errors: [message] },
        "Filter model failed; searching without a generated filter",
      );
      return { raw, filter: null, status: "error", errors: [message] };
    }
  }

  async searchWithDiagnostics(
    query: string,
    options: RagSearchOptions = {},
  ): Promise<{ results: RagResult[]; diagnostics: SearchDiagnostics }> {
    return this.tracer.startActiveSpan("rag-pipeline.search", async (span) => {
      try {
        const opts = { ...DEFAULTS, ...mergeSearchOptions(this.searchDefaults, options) };
        span.setAttribute("tenantId", this.tenantId);
        span.setAttribute("topK", opts.topK);
        span.setAttribute("searchMode", `hybrid-${opts.fusion}-3way`);

        // Fail fast, before any embedding/DB work, on fallback options that contradict each other.
        const useFallback = assertLanguageFallbackOptions(opts, this.languageDetector != null);
        assertRerankVectorGap(opts.rerankVectorGap);

        // Resolve the query language for FTS stemming + keyword/BM25 scoping. Use the explicit
        // option, else infer it from a single-entry `languages` filter (so "search only Spanish
        // docs" also stems the query as Spanish). Required (CODE_REVIEW #12): fail fast — before
        // any embedding/DB work — rather than silently defaulting to English, which mis-stemmed
        // and mis-scoped non-English corpora.
        const queryLanguage =
          opts.language ?? (opts.languages?.length === 1 ? opts.languages[0] : undefined);
        if (!queryLanguage) {
          throw new Error(
            "RagPipeline.search requires an explicit query language: set `language` (e.g. 'en') " +
              "or pass a single-entry `languages` filter. The implicit 'en' default was removed.",
          );
        }

        // Fail closed on attribute filters, before any embedding/DB work: an invalid filter
        // throws FilterValidationError, and a db that cannot apply it in every leg must not
        // silently return unfiltered results.
        const explicitFilter =
          opts.filter !== undefined
            ? assertValidFilter(opts.filter, { limits: this.filterLimits })
            : undefined;
        if (explicitFilter && this.db.supportsAttributeFilters !== true) {
          throw new AttributeFiltersUnsupportedError();
        }
        if (opts.autoFilter && (!this.filterModel || !this.metadataCatalog)) {
          throw new Error(
            "autoFilter requires both `filterModel` and `metadataCatalog` on the RagPipeline config.",
          );
        }
        // Static misconfiguration: fail fast regardless of what the model would return.
        if (opts.autoFilter && this.db.supportsAttributeFilters !== true) {
          throw new AttributeFiltersUnsupportedError();
        }

        // Auto-load merged stop words for the tenant (uses cached Set when available)
        let allStopWords: Set<string>;
        if (this.stopWords?.loadMerged) {
          allStopWords = await this.stopWords.loadMerged(this.tenantId);
        } else if (this.stopWords) {
          allStopWords = new Set<string>();
          const stopWordsMap = await this.stopWords.load(this.tenantId);
          for (const words of stopWordsMap.values()) {
            for (const w of words) allStopWords.add(w);
          }
        } else {
          allStopWords = new Set<string>();
        }

        const embeddings = new Map<string, Promise<number[]>>();
        let synonymLookup: Promise<SynonymLookup> | undefined;
        let generatedFilter: Promise<GeneratedFilter> | undefined;
        const ctx: SearchContext = {
          opts,
          explicitFilter,
          stopWords: allStopWords,
          embed: (text) => {
            let embedding = embeddings.get(text);
            if (!embedding) {
              embedding = this.tracer.startActiveSpan("rag.embedQuery", async (embedSpan) => {
                try {
                  return await this.embedder.embedQuery(text);
                } finally {
                  embedSpan.end();
                }
              });
              embeddings.set(text, embedding);
            }
            return embedding;
          },
          loadSynonyms: () => {
            synonymLookup ??= this.synonyms
              ? this.synonyms.load(this.tenantId)
              : Promise.resolve(new Map());
            return synonymLookup;
          },
          generateFilter: (language) => {
            if (!opts.autoFilter) return Promise.resolve(null);
            generatedFilter ??= this.generateFilter(query, language);
            return generatedFilter;
          },
        };

        const outcome: LanguagePassOutcome & { languageFallback?: LanguageFallbackDiagnostics } =
          useFallback
            ? await this.searchWithFallback(query, ctx, span)
            : await this.searchLanguage(
                {
                  query,
                  textLanguage: queryLanguage,
                  language: queryLanguage,
                  languages: opts.languages,
                  retryWithoutGeneratedFilter: opts.autoFilterRetryOnEmpty !== false,
                },
                ctx,
                span,
              );
        const { generated } = outcome;

        return {
          results: outcome.results,
          diagnostics: {
            explicitFilter: opts.filter ?? null,
            generatedFilter: generated?.raw ?? null,
            generatedFilterStatus: generated?.status ?? "not_requested",
            ...(generated?.errors ? { generatedFilterErrors: generated.errors } : {}),
            retriedWithoutGeneratedFilter: outcome.retried,
            ...(outcome.languageFallback ? { languageFallback: outcome.languageFallback } : {}),
          },
        };
      } finally {
        span.end();
      }
    });
  }

  /** Detect the query language. Never throws: an unsure or failing detector yields null. */
  private async detectQueryLanguage(
    query: string,
  ): Promise<Pick<LanguageFallbackDiagnostics, "queryLanguage" | "detection">> {
    try {
      const detected = await withDeadline(
        "Language detection",
        this.languageDetectionTimeoutMs,
        (signal) =>
          (this.languageDetector as LanguageDetector).detect(query, {
            tenantId: this.tenantId,
            signal,
          }),
      );
      const queryLanguage = usableDetectedCode(detected);
      return { queryLanguage, detection: queryLanguage === null ? "unknown" : "detected" };
    } catch (err) {
      this.logger.warn(
        { tenantId: this.tenantId, error: String(err) },
        "Language detection failed; starting at the first fallback language",
      );
      return { queryLanguage: null, detection: "error" };
    }
  }

  /** Translate the query for one step. Never throws: null means "use the original query". */
  private async translateQuery(
    query: string,
    from: string | null,
    to: string,
  ): Promise<string | null> {
    try {
      const translated = await withDeadline(
        "Query translation",
        this.queryTranslationTimeoutMs,
        (signal) =>
          (this.queryTranslator as QueryTranslator).translate(query, {
            tenantId: this.tenantId,
            from,
            to,
            signal,
          }),
      );
      if (typeof translated !== "string" || !translated.trim()) {
        throw new Error("translator returned no text");
      }
      return translated;
    } catch (err) {
      this.logger.warn(
        { tenantId: this.tenantId, language: to, error: String(err) },
        "Query translation failed; searching with the original query",
      );
      return null;
    }
  }

  /** Search one language at a time until one has a result that reaches its threshold. */
  private async searchWithFallback(
    query: string,
    ctx: SearchContext,
    span: RagSpan,
  ): Promise<LanguagePassOutcome & { languageFallback: LanguageFallbackDiagnostics }> {
    const { opts } = ctx;
    const requested = opts.language as string; // checked by assertLanguageFallbackOptions
    const { queryLanguage, detection } =
      requested === AUTO_LANGUAGE
        ? await this.detectQueryLanguage(query)
        : { queryLanguage: requested, detection: "explicit" as const };
    const steps = buildLanguageSteps(queryLanguage, opts.fallbackLanguages ?? []);

    const translations = new Map<string, Promise<string | null>>();
    const translate = (to: string) => {
      let translation = translations.get(to);
      if (!translation) {
        translation = this.translateQuery(query, queryLanguage, to);
        translations.set(to, translation);
      }
      return translation;
    };

    const runChain = async (ignoreGeneratedFilter: boolean) => {
      const tried: LanguageStepDiagnostics[] = [];
      let allEmpty = true;
      let last: LanguagePassOutcome | undefined;
      let matchedLanguage: string | null = null;
      for (const step of steps) {
        const { language, languages, crossLanguage } = step;
        const shouldTranslate = crossLanguage && this.queryTranslator !== undefined;
        const translated = shouldTranslate ? await translate(language) : null;
        last = await this.tracer.startActiveSpan("rag.languageStep", async (stepSpan) => {
          try {
            stepSpan.setAttribute("translated", translated !== null);
            return await this.searchLanguage(
              {
                query: translated ?? query,
                textLanguage: translated === null ? (queryLanguage ?? language) : language,
                language,
                languages,
                thresholds: thresholdsFor(opts, crossLanguage),
                ignoreGeneratedFilter,
              },
              ctx,
              stepSpan,
            );
          } finally {
            stepSpan.end();
          }
        });
        tried.push({
          language,
          languages,
          translation: !shouldTranslate
            ? "not_requested"
            : translated === null
              ? "error"
              : "applied",
          ...(translated !== null ? { translatedQuery: translated } : {}),
          topScores: last.topScores,
          matchCount: last.results.length,
        });
        allEmpty &&= last.empty;
        if (last.results.length > 0) {
          matchedLanguage = language;
          break;
        }
      }
      // assertLanguageFallbackOptions guarantees at least one step.
      return { last: last as LanguagePassOutcome, tried, allEmpty, matchedLanguage };
    };

    let chain = await runChain(false);
    // As in a single-language search, a generated filter under which nothing at all is found is
    // likelier a bad guess. Decided over the whole chain, so that a language that merely lacks
    // filtered documents still falls through to the next one with the filter in place.
    let retried = false;
    if (
      chain.last.generated?.status === "applied" &&
      opts.autoFilterRetryOnEmpty !== false &&
      chain.allEmpty
    ) {
      retried = true;
      chain = await runChain(true);
    }

    span.setAttribute("language", queryLanguage ?? "unknown");
    span.setAttribute("languageDetection", detection);
    span.setAttribute("matchedLanguage", chain.matchedLanguage ?? "none");
    span.setAttribute("languagesTried", chain.tried.length);
    span.setAttribute("retriedWithoutGeneratedFilter", retried);
    span.setAttribute("resultCount", chain.last.results.length);
    return {
      ...chain.last,
      retried,
      languageFallback: {
        queryLanguage,
        detection,
        steps: chain.tried,
        matchedLanguage: chain.matchedLanguage,
      },
    };
  }

  /** Prepare the query for one language, run the three legs, fuse and optionally rerank. */
  private async searchLanguage(
    pass: LanguagePass,
    ctx: SearchContext,
    span: RagSpan,
  ): Promise<LanguagePassOutcome> {
    const { opts, explicitFilter } = ctx;
    span.setAttribute("language", pass.language);

    // Strip trailing punctuation from each word before matching. filter(Boolean) drops
    // empty tokens from leading/trailing whitespace and words reduced to "" by stripping.
    let searchQuery = pass.query
      .toLowerCase()
      .split(/\s+/)
      .map(stripTrailingPunctuation)
      .filter(Boolean)
      .join(" ");

    // Apply NLP normalization (abbreviation expansion) before stop-word removal.
    if (opts.normalizer) {
      const preNormalized = searchQuery;
      searchQuery = opts.normalizer.normalize(searchQuery, pass.textLanguage);
      // Fallback to the pre-normalization string (already lowercased + punctuation-stripped),
      // not the raw `query`, so an emptied normalization doesn't re-introduce casing/punctuation.
      if (!searchQuery.trim()) searchQuery = preNormalized;
      span.setAttribute("normalizerApplied", true);
    }

    // Natural-language query (normalized, but NOT stop-word-stripped). Used for the
    // dense vector embedding and the cross-encoder reranker: stop-word removal helps the
    // lexical legs (trigram/FTS) but degrades dense retrieval with sentence-trained
    // embedding models (e.g. e5), which expect natural language.
    const naturalQuery = searchQuery;

    // Orthographic normalization for the LEXICAL legs only (never the embedding/reranker).
    let lexicalQuery = naturalQuery;
    if (this.normalizer) {
      const preOrtho = lexicalQuery;
      lexicalQuery = await this.normalizer.normalize(lexicalQuery, pass.language);
      // A folding normalizer never empties text, but guard anyway.
      if (!lexicalQuery.trim()) lexicalQuery = preOrtho;
      span.setAttribute("orthographicNormalizerApplied", true);
    }

    // Word segmentation for the LEXICAL legs only (Thai/CJK). Boundary-aware tokens let
    // stop-word removal, synonym n-grams, trigram word_similarity, and tsvector match.
    // naturalQuery (embedding + reranker) stays UNsegmented.
    if (this.segmenter) {
      const preSeg = lexicalQuery;
      lexicalQuery = await this.segmenter.segment(lexicalQuery, pass.language);
      if (!lexicalQuery.trim()) lexicalQuery = preSeg;
      span.setAttribute("segmenterApplied", true);
    }

    // True only when stop-word removal actually dropped a word from the lexical query.
    let stopWordsApplied = false;
    if (ctx.stopWords.size > 0) {
      const preStop = lexicalQuery;
      lexicalQuery = removeStopWords(lexicalQuery, ctx.stopWords);
      // Fall back to the normalized (pre-stop-word) form, not the raw query.
      if (!lexicalQuery.trim()) lexicalQuery = preStop;
      stopWordsApplied = lexicalQuery !== preStop;
    }
    span.setAttribute("stopWordsApplied", stopWordsApplied);

    const candidateLimit = opts.topK * opts.candidateMultiplier;

    // Embed query + load synonyms in parallel (independent async operations)
    const [queryEmbedding, synonymLookup, generated] = await Promise.all([
      // Embed the natural query (stop words preserved) — see naturalQuery above.
      ctx.embed(naturalQuery),
      ctx.loadSynonyms(),
      // Filter generation runs concurrently with embedding; it never throws.
      ctx.generateFilter(pass.language),
    ]);

    const generatedFilter = pass.ignoreGeneratedFilter ? null : (generated?.filter ?? null);
    const attributeFilter: ValidatedFilter | undefined =
      explicitFilter && generatedFilter
        ? { and: [explicitFilter, generatedFilter] }
        : (explicitFilter ?? generatedFilter ?? undefined);
    if (attributeFilter && this.db.supportsAttributeFilters !== true) {
      throw new AttributeFiltersUnsupportedError();
    }
    span.setAttribute("generatedFilterStatus", generated?.status ?? "not_requested");

    span.setAttribute("synonymsApplied", synonymLookup.size > 0);
    const embeddingStr = `[${queryEmbedding.join(",")}]`;

    // A leg with weight 0 is disabled: the adapter skips its query, and its rows (if an
    // adapter returns any anyway) are discarded before fusion and the empty-result check.
    const skipLegs: SearchLeg[] = [];
    if (opts.vectorWeight === 0) skipLegs.push("vector");
    if (opts.keywordWeight === 0) skipLegs.push("keyword");
    if (opts.ftsWeight === 0) skipLegs.push("fts");

    // Run 3-way hybrid search
    const runSearch = (filter: ValidatedFilter | undefined) =>
      this.tracer.startActiveSpan("rag.dbSearch", async (dbSpan) => {
        try {
          const rows = await this.db.hybridSearch({
            tenantId: this.tenantId,
            embeddingStr,
            query: lexicalQuery,
            synonymLookup,
            language: pass.language,
            candidateLimit,
            vectorMinScore: opts.vectorMinScore,
            keywordMinScore: opts.keywordMinScore,
            sourceTypes: opts.sourceTypes,
            sourceIds: opts.sourceIds,
            languages: pass.languages,
            attributeFilter: filter,
            ...(skipLegs.length > 0 ? { skipLegs } : {}),
          });
          return {
            vectorRows: skipLegs.includes("vector") ? [] : rows.vectorRows,
            keywordRows: skipLegs.includes("keyword") ? [] : rows.keywordRows,
            ftsRows: skipLegs.includes("fts") ? [] : rows.ftsRows,
          };
        } finally {
          dbSpan.end();
        }
      });
    let results = await runSearch(attributeFilter);
    const isEmpty = () =>
      results.vectorRows.length + results.keywordRows.length + results.ftsRows.length === 0;

    // A generated filter that wipes out every leg is likelier a bad guess than a true
    // empty answer: retry once with only the explicit filter, reusing the embedding.
    let retried = false;
    if (generated?.status === "applied" && pass.retryWithoutGeneratedFilter && isEmpty()) {
      retried = true;
      results = await runSearch(explicitFilter);
    }
    span.setAttribute("retriedWithoutGeneratedFilter", retried);

    // Rerank the BOUNDED UNION, not just the RRF top-K: when reranking, fuse up to
    // max(topK, rerankCandidates) candidates so the cross-encoder can recover a true
    // positive a leg surfaced but RRF ranked below topK (instead of cutting it pre-rerank).
    // The pipeline caps the reranked output at topK. When not reranking, fuse exactly topK.
    const shouldRerank = opts.rerank === true && this.reranker != null;
    const fusedLimit = shouldRerank
      ? Math.max(opts.topK, opts.rerankCandidates ?? opts.topK)
      : opts.topK;
    // With match thresholds, keep every candidate: one that passes the leg thresholds can be fused
    // below ones that do not, so the cut to fusedLimit has to come after that check.
    const { thresholds } = pass;
    const fusionLimit = thresholds ? Number.POSITIVE_INFINITY : fusedLimit;
    const legsForFusion = [
      { items: results.vectorRows, name: "vector" as const },
      { items: results.keywordRows, name: "keyword" as const },
      { items: results.ftsRows, name: "fts" as const },
    ];
    const fusionWeights = [opts.vectorWeight, opts.keywordWeight, opts.ftsWeight];
    const fused =
      opts.fusion === "linear"
        ? applyLinearFusion(legsForFusion, fusionLimit, fusionWeights, opts.fusionNormalizer)
        : applyRRF(legsForFusion, opts.rrfK, fusionLimit, fusionWeights);
    span.setAttribute("fusion", opts.fusion);

    // Post-RRF relevance cutoff
    const cutByRelevance = (items: RagResult[]) => {
      if (!opts.minRelevance || items.length === 0) return items;
      const threshold = items[0].score * opts.minRelevance;
      return items.filter((r) => r.score >= threshold);
    };
    // Results that match on their raw leg scores. Checked before the relevance cutoff, which would
    // otherwise measure them against a top result that does not match.
    const legMatches = thresholds
      ? cutByRelevance(fused.filter((r) => passesLegThresholds(r, thresholds)))
      : cutByRelevance(fused);
    const rerankerDecides = shouldRerank && thresholds?.reranker !== undefined;
    let filtered = (rerankerDecides ? cutByRelevance(fused) : legMatches).slice(0, fusedLimit);

    const topScores: MatchThresholds = {};
    const topVector = maxScore(results.vectorRows);
    const topKeyword = maxScore(results.keywordRows);
    if (topVector !== undefined) topScores.vector = topVector;
    if (topKeyword !== undefined) topScores.keyword = topKeyword;

    // Cross-encoder reranking: reorder by joint query-document relevance
    const { close, rest } = splitByVectorGap(filtered, shouldRerank ? opts.rerankVectorGap : null);
    // An unscored candidate cannot clear a floor in reranker units, so with one of those the
    // reranker always runs and the candidates outside the gap are dropped.
    const needsRerankerScore =
      opts.rerankerMinAbsoluteScore > 0 || thresholds?.reranker !== undefined;
    // One close candidate is clearly ahead on vector score: there is nothing to reorder.
    const gapSkipsRerank =
      shouldRerank &&
      opts.rerankVectorGap != null &&
      close.length === 1 &&
      close[0].legScores?.vector !== undefined &&
      !needsRerankerScore;
    const rerankerApplied = shouldRerank && !gapSkipsRerank;
    span.setAttribute("rerankerApplied", rerankerApplied);

    let rerankInputCount = 0;
    if (gapSkipsRerank) {
      filtered = [...close, ...rest].slice(0, opts.topK);
    } else if (shouldRerank && filtered.length > 0) {
      rerankInputCount = close.length;
      filtered = await this.tracer.startActiveSpan("rag.rerank", async (rerankSpan) => {
        try {
          rerankSpan.setAttribute("inputCount", close.length);
          // Rerankers return fresh objects without per-leg stats: restore them from the
          // fused candidates so legScores/legRanks survive reranking.
          const reranked = restoreLegStats(
            (await this.reranker?.rerank(naturalQuery, close, opts.topK)) ?? close,
            close,
          );

          // Two independent floors; a result must clear both active ones.
          //  - relative: a fraction of the top reranked score. Model-agnostic (reranker score
          //    scales differ wildly), so this is the everyday "drop unrelated" knob. Skipped
          //    when the top score is not positive (fraction-of-top is meaningless for raw logits).
          //  - absolute: a hard floor in the model's own score units. Off by default; opt in
          //    only when calibrated to your reranker.
          // Seed with the first score (not 0) so the max is correct even when every
          // reranker score is negative (raw logits); the topScore > 0 guard below then
          // decides whether the relative floor applies.
          const topScore = reranked.reduce(
            (max, r) => (r.score > max ? r.score : max),
            reranked[0]?.score ?? Number.NEGATIVE_INFINITY,
          );
          if (Number.isFinite(topScore)) topScores.reranker = topScore;
          const relThreshold =
            opts.rerankerMinRelativeScore > 0 && topScore > 0
              ? opts.rerankerMinRelativeScore * topScore
              : Number.NEGATIVE_INFINITY;
          const absThreshold =
            opts.rerankerMinAbsoluteScore > 0
              ? opts.rerankerMinAbsoluteScore
              : Number.NEGATIVE_INFINITY;
          const matchThreshold = thresholds?.reranker ?? Number.NEGATIVE_INFINITY;
          // Order by reranker score and cap at topK: a reranker may ignore topN, and the
          // input here can hold up to max(topK, rerankCandidates) results.
          const kept = reranked
            .filter(
              (r) =>
                r.score >= relThreshold && r.score >= absThreshold && r.score >= matchThreshold,
            )
            .sort((a, b) => b.score - a.score);
          // A reranker that kept nothing found the close candidates irrelevant: the rest are not
          // an answer either.
          const result = (kept.length > 0 && !needsRerankerScore ? [...kept, ...rest] : kept).slice(
            0,
            opts.topK,
          );
          rerankSpan.setAttribute("outputCount", result.length);
          return result;
        } catch (err) {
          // Graceful degradation: return the fused top-K if the reranker fails. Fused scores are on
          // another scale than a reranker threshold, so the leg thresholds decide what matches.
          rerankSpan.setAttribute("error", true);
          this.logger.warn(
            { tenantId: this.tenantId, error: String(err) },
            "Reranker failed, falling back to RRF results",
          );
          return legMatches.slice(0, opts.topK);
        } finally {
          rerankSpan.end();
        }
      });
    }

    span.setAttribute("vectorCandidates", results.vectorRows.length);
    span.setAttribute("keywordCandidates", results.keywordRows.length);
    span.setAttribute("ftsCandidates", results.ftsRows.length);
    span.setAttribute("resultCount", filtered.length);

    if (filtered.length === 0) {
      this.logger.debug?.(
        { tenantId: this.tenantId, query: lexicalQuery },
        "Search returned 0 results",
      );
    }

    this.logger.debug?.(
      {
        tenantId: this.tenantId,
        resultCount: filtered.length,
        vectorCandidates: results.vectorRows.length,
        keywordCandidates: results.keywordRows.length,
        ftsCandidates: results.ftsRows.length,
        rerankerApplied,
        rerankInputCount,
        stopWordsApplied,
        synonymsApplied: synonymLookup.size > 0,
      },
      "Search completed",
    );

    return { results: filtered, generated, retried, empty: isEmpty(), topScores };
  }
}

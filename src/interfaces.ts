import type { ValidatedFilter } from "./metadata/filterSchema.js";
import type {
  Chunk,
  DeleteOlderThanParams,
  ExportRow,
  ExportVectorsParams,
  HybridSearchParams,
  MetadataCatalog,
  RagResult,
  RankedCandidate,
  SynonymLookup,
  VectorSearchParams,
} from "./types.js";

/**
 * Chunking contract implemented by `Chunker`: a synchronous `chunk()` plus an optional async
 * `chunkSegmented()`. Other chunkers don't need it: `RagIndexer.index()` takes a `Chunk[]` from
 * any source, including an async chunker.
 */
export interface ChunkingProvider {
  chunk(text: string, metadata?: Record<string, string>): Chunk[];
  /** Optional async variant using an injected Segmenter for word-aware boundaries on
   *  whitespace-less scripts (Thai/CJK). Emits natural (unsegmented) chunk content. */
  chunkSegmented?(text: string, metadata?: Record<string, string>): Promise<Chunk[]>;
}

/**
 * Text chunker for the pipeline-config provider map. Unlike `ChunkingProvider`, `chunk` takes the
 * metadata as a required argument and may be async.
 */
export interface TextChunker {
  chunk(text: string, metadata: Record<string, string>): Chunk[] | Promise<Chunk[]>;
}

/** SQL execution — consumer provides their DB connection. */
export interface SqlClient {
  query<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]>;
}

/** Connection provider — consumer handles routing + RLS if needed. */
export interface TransactionProvider {
  withConnection<T>(fn: (client: SqlClient) => Promise<T>): Promise<T>;
}

/** Embedding provider. */
export interface EmbeddingProvider {
  embedQuery(text: string): Promise<number[]>;
  embedDocuments(texts: string[]): Promise<number[][]>;
}

/** Stop words provider (optional — search works without it). */
export interface StopWordsProvider {
  /**
   * Load per-language stop words. The returned map and its sets may be a shared
   * cached reference — treat as read-only; mutating them can corrupt the cache.
   */
  load(tenantId: string): Promise<Map<string, Set<string>>>;
  /**
   * Optional pre-merged set across all languages (avoids per-search merging).
   * May be a shared cached reference — treat as read-only.
   */
  loadMerged?(tenantId: string): Promise<Set<string>>;
  invalidate(tenantId: string): void;
}

/** Synonym provider (optional — FTS works without expansion). */
export interface SynonymProvider {
  /**
   * Load the synonym lookup. The returned map may be a shared cached reference —
   * treat as read-only; mutating it can corrupt the cache.
   */
  load(tenantId: string): Promise<SynonymLookup>;
  invalidate(tenantId: string): void;
}

/** Observability logger (optional — no-ops when not provided). */
export interface RagLogger {
  debug?(obj: Record<string, unknown>, msg: string): void;
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

/** Span handle passed to RagTracer callbacks. */
export interface RagSpan {
  setAttribute(key: string, value: unknown): void;
  end(): void;
}

/** Observability tracer (optional — no-ops when not provided). */
export interface RagTracer {
  startActiveSpan<T>(name: string, fn: (span: RagSpan) => Promise<T>): Promise<T>;
}

/** Cross-encoder reranker (optional — improves relevance post-RRF). */
/**
 * Cross-encoder reranker. Return results with `score` set to the reranker's relevance score; the
 * pipeline sorts by that score, applies the reranker score floors and keeps the first `topN`.
 */
export interface RerankerProvider {
  rerank(query: string, results: RagResult[], topN: number): Promise<RagResult[]>;
}

/** Database adapter for RAG search operations. */
export interface RagDatabase {
  /**
   * True when this adapter applies `HybridSearchParams.attributeFilter` inside every search leg.
   * Optional so existing custom implementations still compile; absent means unsupported and the
   * pipeline rejects filtered searches rather than silently ignoring the filter.
   */
  readonly supportsAttributeFilters?: boolean;

  /**
   * True when `vectorSearch` applies `VectorSearchParams.attributeFilter`. Separate from
   * `supportsAttributeFilters` (which also covers the FTS leg). Absent means unsupported:
   * `searchByVector` / `similarTo` / `findNearDuplicates` then reject a filter (fail closed).
   */
  readonly supportsVectorAttributeFilters?: boolean;

  /** Vector-only search (optional capability). */
  vectorSearch?(p: VectorSearchParams): Promise<RankedCandidate[]>;
  /** Delete rows older than a cutoff; returns total rows deleted (optional capability). */
  deleteOlderThan?(p: DeleteOlderThanParams): Promise<number>;
  /** Keyset-paginated export of stored embeddings (optional capability). */
  exportVectors?(p: ExportVectorsParams): Promise<ExportRow[]>;

  /** Execute the 3-way hybrid search (vector + keyword + FTS). */
  hybridSearch(params: HybridSearchParams): Promise<{
    vectorRows: RankedCandidate[];
    keywordRows: RankedCandidate[];
    ftsRows: RankedCandidate[];
  }>;

  /** Insert chunks into the rag_documents table. */
  insertChunks(
    tenantId: string,
    chunks: Array<{
      sourceType: string;
      sourceId: string;
      chunkIndex: string;
      content: string;
      contentNormalized: string;
      language: string;
      embedding: number[];
      metadata: string;
      /** Serialized attribute JSON; defaults to "[]" when omitted. */
      attributes?: string;
    }>,
  ): Promise<void>;

  /** Delete all chunks for a given source. */
  deleteBySource(tenantId: string, sourceType: string, sourceId: string): Promise<void>;

  /**
   * Atomically replace all chunks for a source: DELETE the source's existing chunks then INSERT
   * the new ones inside ONE transaction (BEGIN/COMMIT, ROLLBACK on error). Used by re-indexing so
   * a failed INSERT can never leave the source with the old data deleted and nothing in its place.
   * `chunks` must all belong to (sourceType, sourceId).
   */
  replaceSource(
    tenantId: string,
    sourceType: string,
    sourceId: string,
    chunks: Array<{
      sourceType: string;
      sourceId: string;
      chunkIndex: string;
      content: string;
      contentNormalized: string;
      language: string;
      embedding: number[];
      metadata: string;
      /** Serialized attribute JSON; defaults to "[]" when omitted. */
      attributes?: string;
    }>,
  ): Promise<void>;
}

/** A documents table and the prefix of its index names. */
export interface StoreTable {
  table: string;
  indexPrefix: string;
}

/** Context passed to an FtsStrategy for one FTS-leg execution. */
export interface FtsContext {
  tenantId: string;
  /** Normalized, stop-words-removed query (the strategy builds its own FTS query form from this). */
  query: string;
  synonyms: SynonymLookup;
  /** Language code for stemming / config selection (e.g. 'en', 'fr-FR'). */
  language: string;
  candidateLimit: number;
  sourceTypes?: string[];
  sourceIds?: string[];
  languages?: string[];
  /** Already-validated attribute filter the strategy must apply in its SQL. */
  attributeFilter?: ValidatedFilter;
  /** Set only for a non-default table (see `StoreTable`). */
  store?: StoreTable;
}

/**
 * Pluggable full-text-search leg. Implementations own the FTS query-string form
 * AND the FTS-leg SQL. Injected into PostgresRagDatabase (default: TsvectorFts).
 */
export interface FtsStrategy {
  /** True when `search` honors `FtsContext.attributeFilter`. Absent means unsupported. */
  readonly supportsAttributeFilters?: boolean;
  /** True when `search` honors `FtsContext.store`. Absent means unsupported. */
  readonly supportsCustomTable?: boolean;
  /** Run the FTS leg against one connection and return ranked candidates (best first). */
  search(client: SqlClient, ctx: FtsContext): Promise<RankedCandidate[]>;
}

/**
 * Lexical text normalization, applied symmetrically to indexed content and the lexical query.
 * Orthographic folding now (pure TS); a future external CAMeL/Farasa service is a drop-in impl.
 * Async-capable so an HTTP-backed implementation needs no other code changes.
 *
 * NOTE: distinct from the per-search `RagSearchOptions.normalizer` (a synchronous semantic
 * query-rewriter that also feeds the embedding). This provider feeds the LEXICAL legs only.
 */
export interface Normalizer {
  normalize(text: string, language: string): string | Promise<string>;
}

/**
 * Word segmentation for scripts without whitespace word boundaries (Thai, CJK, …).
 * Applied symmetrically to indexed content and the lexical query; feeds the LEXICAL
 * legs only (never the dense embedding or the reranker). Language-gated: implementations
 * return the input unchanged for languages they don't handle. Async-capable so an
 * HTTP-backed segmenter is a drop-in, exactly like Normalizer.
 *
 * CONTRACT (space-insertion only): segment() may INSERT whitespace at word boundaries
 * but must otherwise preserve the original non-whitespace characters in order (no
 * reordering, substitution, or dropping). Word boundaries are expected to fall BETWEEN
 * grapheme clusters (never between a base character and its combining marks) — the shipped
 * IntlSegmenterAdapter satisfies this; a custom segmenter that splits mid-cluster could let
 * the Chunker start a chunk with an orphaned mark. The Chunker relies on the space-insertion
 * contract to reconstruct natural (unsegmented) chunk text (see Chunker.chunkSegmented).
 */
export interface Segmenter {
  /** Return `text` rewritten as space-joined word tokens, or unchanged for a language
   *  this segmenter does not handle. */
  segment(text: string, language: string): string | Promise<string>;
  /** Whether this segmenter rewrites `language`. Lets PostgresRagDatabase route a
   *  segmented language's keyword leg to trgm instead of pg_bigm. Routing only — this
   *  method must never segment. Must agree with `segment`. */
  segmentsLanguage(language: string): boolean;
}

/** Describes which metadata keys exist for a tenant (observed in data + registered). */
export interface MetadataCatalogProvider {
  describe(tenantId: string): Promise<MetadataCatalog>;
  invalidate(tenantId: string): void;
}

/**
 * Identifies the language of a query for `language: "auto"`. Confidence scales differ between
 * tools, so the detector itself decides when it is unsure and returns null; the search then starts
 * at the first fallback language. Return codes your documents are indexed with ("es", not "spa").
 */
export interface LanguageDetector {
  detect(
    query: string,
    ctx: {
      tenantId: string;
      /** Aborted when `languageDetectionTimeoutMs` expires. */
      signal?: AbortSignal;
    },
  ): string | null | Promise<string | null>;
}

/**
 * Translates a query into the language of a fallback step. The translation feeds that step's
 * embedding, reranker and lexical legs. When it throws, returns blank text or times out, the
 * original query is used instead.
 */
export interface QueryTranslator {
  translate(
    query: string,
    ctx: {
      tenantId: string;
      /** The query's language code, or null when unknown. */
      from: string | null;
      /** The step's language code. */
      to: string;
      /** Aborted when `queryTranslationTimeoutMs` expires; cancel in-flight work on it. */
      signal?: AbortSignal;
    },
  ): Promise<string>;
}

/** Context passed to a filter model alongside the query and catalog. */
export interface FilterModelContext {
  tenantId: string;
  /** The query's language. When `language: "auto"` could not tell, the first language searched. */
  language: string;
  /** Aborted when the pipeline's `filterTimeoutMs` deadline expires; cancel in-flight work on it. */
  signal?: AbortSignal;
}

/**
 * Turns a user query into a metadata filter. The return type is `unknown` on purpose:
 * the pipeline validates whatever comes back against the catalog before using it.
 */
export interface FilterModelProvider {
  generateFilter(
    query: string,
    catalog: MetadataCatalog,
    ctx: FilterModelContext,
  ): Promise<unknown>;
}

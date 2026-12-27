import { AttributeFiltersUnsupportedError } from "../errors.js";
import type {
  FtsStrategy,
  RagDatabase,
  Segmenter,
  SqlClient,
  TransactionProvider,
} from "../interfaces.js";
import { CJK_LANGUAGES } from "../recommend.js";
import type {
  DeleteOlderThanParams,
  ExportRow,
  ExportVectorsParams,
  HybridSearchParams,
  RankedCandidate,
  VectorSearchParams,
} from "../types.js";
import { TsvectorFts } from "./fts/TsvectorFts.js";
import { type PgContext, withTransaction } from "./pgContext.js";
import { exportVectors as pgExportVectors } from "./pgExport.js";
import { deleteOlderThan as pgDeleteOlderThan } from "./pgRetention.js";
import { vectorSearch as pgVectorSearch } from "./pgVectorSearch.js";
import { buildFilters, SCORE_TIE_BREAK, toRankedCandidate } from "./sqlHelpers.js";
import {
  assertIdentifier,
  DEFAULT_INDEX_PREFIX,
  DEFAULT_TABLE,
  type StoreTable,
} from "./tableName.js";
import { buildHybridVectorLegSql } from "./vectorSql.js";

const CJK_LANGUAGE_SET = new Set(CJK_LANGUAGES);

/** Default number of IVFFlat lists to probe per vector search (postgres default is 1). */
const DEFAULT_IVFFLAT_PROBES = 10;

/** Chunks per INSERT: each binds 10 parameters and one statement takes at most 65535. */
const INSERT_BATCH_SIZE = 6553;

/**
 * Internal candidate-generation floor for the CJK bigram index probe (`content =% $2`).
 * NOT the relevance threshold — relevance is the query-bigram coverage gate (keywordMinScore).
 *
 * `=%` rechecks pg_bigm's SYMMETRIC similarity ≈ (shared bigrams / DISTINCT doc bigrams), so this
 * floor must sit below the smallest similarity a coverage-passing match can have on the LARGEST
 * chunk we index. bge-m3 allows 8192-token chunks (≈ up to ~8k distinct CJK bigrams): a coverage-
 * 0.75 hit on an 8k-distinct-bigram chunk has similarity ≈ 7.5e-4 — which a 1e-3 floor silently
 * DROPPED. It must also stay > 0: at exactly 0, `sim >= 0` holds for every row, so `=%` matches the
 * whole table (no index selectivity). 1e-4 is the verified middle — it keeps coverage-passing
 * matches for chunks up to ~20k distinct bigrams while still excluding non-sharers.
 */
const CJK_BIGM_CANDIDATE_FLOOR = 0.0001;

export type IvfflatIterativeScan = "off" | "relaxed_order";

const IVFFLAT_ITERATIVE_SCAN_MODES: readonly string[] = ["off", "relaxed_order"];

export interface PostgresRagDatabaseOptions {
  /** Enable pg_bigm for CJK keyword search. Requires the pg_bigm extension. Default: false. */
  cjk?: boolean;
  /** FTS strategy for the FTS leg. Default: new TsvectorFts(). Use new Bm25Fts() with migration 011. */
  fts?: FtsStrategy;
  /**
   * Documents table to read and write. Default: "rag_documents". Any other table needs an FTS
   * strategy that sets `supportsCustomTable`.
   */
  table?: string;
  /**
   * Prefix of the table's index names (BM25 index routing). Required with a custom `table`;
   * otherwise it must be left unset or be the default "idx_rag_".
   */
  indexPrefix?: string;
  /**
   * IVFFlat lists probed per vector search via `SET LOCAL ivfflat.probes`. Postgres defaults to 1
   * (scanning 1 of `lists` cells → poor recall); higher trades latency for recall. Default: 10.
   * Ignored when the migration-010 vchordrq index is in use. Must be a positive integer.
   */
  ivfflatProbes?: number;
  /**
   * pgvector 0.8 iterative index scans (`ivfflat.iterative_scan`). A selective filter applied
   * inside an approximate scan can return fewer than `candidateLimit` rows; an iterative scan keeps
   * probing more lists until enough rows pass. "relaxed_order" may return results slightly out of
   * order (the leg re-sorts them). "strict_order" is HNSW-only in pgvector and is rejected for
   * IVFFlat. Default: "off". A no-op for the vchordrq index.
   */
  ivfflatIterativeScan?: IvfflatIterativeScan;
  /**
   * Upper bound on lists probed during an iterative scan (`ivfflat.max_probes`). Only applied when
   * `ivfflatIterativeScan` isn't "off". Must be a positive integer. Default when iterative scan is
   * on: `4 * ivfflatProbes` (40 with the default probes), so a filter matching nothing doesn't scan
   * the whole index; very selective filters may then return fewer than `candidateLimit` rows.
   */
  ivfflatMaxProbes?: number;
  /**
   * Whether the tuned search legs open their own `BEGIN`/`COMMIT` around the planner-GUC
   * `set_config` calls + SELECT. Default: true. Set false when the consumer's `withConnection`
   * ALREADY runs the callback inside an interactive transaction (e.g. a postgres.js
   * `withTenantSql` that does `SET LOCAL app.current_tenant_id` for RLS): a nested `BEGIN` warns
   * "there is already a transaction in progress" and the inner `COMMIT` would end the consumer's
   * tenant transaction early (discarding its `SET LOCAL`). When false, the
   * `set_config(..., is_local => true)` calls and the SELECT run in the AMBIENT transaction
   * (the GUCs stay transaction-local to it), and rollback on error is the consumer's
   * responsibility — the adapter rethrows without issuing ROLLBACK.
   */
  manageTransaction?: boolean;
  /**
   * Optional Segmenter. Used FOR ROUTING ONLY (never segments here): a CJK language the
   * segmenter handles routes its keyword leg to trgm-on-content_normalized instead of pg_bigm
   * (which assumes raw, unsegmented content). Pass the SAME instance you inject on RagPipeline
   * and RagIndexer so indexing, querying, and routing stay consistent.
   */
  segmenter?: Segmenter;
  /**
   * Expected embedding dimension. When set, an embedding whose length differs is rejected with a
   * clear error BEFORE any SQL runs (search and insert), instead of a pgvector error mid-query.
   * Must be a positive integer. Default: unchecked.
   */
  embeddingDimensions?: number;
  /**
   * @internal Test seam: replace the producer-module delegates (vector-leg SQL builder, vector
   * search, retention, export) without process-wide module mocking. Not part of the public API.
   */
  delegates?: Partial<PgDelegates>;
}

/** @internal */
export interface PgDelegates {
  buildHybridVectorLegSql: typeof buildHybridVectorLegSql;
  vectorSearch: typeof pgVectorSearch;
  deleteOlderThan: typeof pgDeleteOlderThan;
  exportVectors: typeof pgExportVectors;
}

interface KeywordLegSql {
  sql: string;
  params: unknown[];
  /** Planner GUCs applied transaction-locally before the SELECT (name is a trusted constant). */
  gucs: Array<{ name: string; value: string }>;
}

/**
 * pg_trgm keyword leg: asymmetric word-similarity, index-driven via the `<%` operator.
 * Threshold (keywordMinScore) is applied via the pg_trgm.word_similarity_threshold GUC.
 */
function buildTrigramKeywordSql(params: HybridSearchParams, table: string): KeywordLegSql {
  const baseParams: unknown[] = [params.tenantId, params.query, params.candidateLimit];
  const f = buildFilters(params, 4);
  // attributes is cast to text only in the outer query, above the LIMIT, so the cast runs on at
  // most candidateLimit rows instead of every matched row below the Sort.
  const sql = `
          SELECT id, content, source_type, source_id, chunk_index, metadata, attributes::text AS attributes, score
          FROM (
            SELECT id, content, source_type, source_id, chunk_index, metadata, attributes,
                   word_similarity($2, content_normalized) as score
            FROM ${table}
            WHERE tenant_id = $1
              AND $2 <% content_normalized
              ${f.clause}
            ORDER BY word_similarity($2, content_normalized) DESC, ${SCORE_TIE_BREAK}
            LIMIT $3
          ) top
          ORDER BY score DESC, ${SCORE_TIE_BREAK}
        `;
  return {
    sql,
    params: [...baseParams, ...f.params],
    gucs: [{ name: "pg_trgm.word_similarity_threshold", value: String(params.keywordMinScore) }],
  };
}

/**
 * pg_bigm keyword leg for CJK: scores by query-bigram COVERAGE
 * (shared bigrams / query bigrams) — length-independent, the pg_bigm analog of pg_trgm
 * word_similarity. The `=%` operator is demoted to a pure gin_bigm_ops index probe (candidate
 * net, gated by the low CJK_BIGM_CANDIDATE_FLOOR); coverage (>= keywordMinScore) is the relevance
 * filter AND the rank order.
 *
 * The `q` CTE drops show_bigm's space-padded BOUNDARY bigrams (`" X"`, `"X "`) from the query set.
 * pg_bigm pads only the whole string, so a boundary bigram can match only at a chunk's first/last
 * character — never an interior occurrence — yet it would otherwise inflate the denominator and
 * sink short queries (a mid-text 2-char hit like 手机 scores 1/3 ≈ 0.33, below threshold). Counting
 * only interior character bigrams fixes that. Two tradeoffs, both softened by RRF + the other legs:
 * a cross-word substring (价格 inside 评价格外) still matches — inherent to any non-segmenting
 * matcher — and a space-separated multi-token query OR-matches its tokens (rare in CJK).
 */
function buildBigmCoverageKeywordSql(params: HybridSearchParams, table: string): KeywordLegSql {
  // $1 tenant, $2 query, $3 candidateLimit, $4 coverage threshold (keywordMinScore); filters from $5.
  const baseParams: unknown[] = [
    params.tenantId,
    params.query,
    params.candidateLimit,
    params.keywordMinScore,
  ];
  const f = buildFilters(params, 5);
  const sql = `
          WITH q AS (
            SELECT ARRAY(SELECT b FROM unnest(show_bigm($2)) AS b WHERE b NOT LIKE '% %') AS qb
          )
          SELECT id, content, source_type, source_id, chunk_index, metadata, attributes::text AS attributes, score
          FROM (
            SELECT id, content, source_type, source_id, chunk_index, metadata, attributes, score FROM (
              SELECT id, content, source_type, source_id, chunk_index, metadata, attributes,
                     cardinality(ARRAY(SELECT unnest(q.qb)
                                       INTERSECT
                                       SELECT unnest(show_bigm(content))))::float
                       / NULLIF(cardinality(q.qb), 0) AS score
              FROM ${table}, q
              WHERE tenant_id = $1
                AND content =% $2
                ${f.clause}
            ) c
            WHERE score >= $4
            ORDER BY score DESC, ${SCORE_TIE_BREAK}
            LIMIT $3
          ) top
          ORDER BY score DESC, ${SCORE_TIE_BREAK}
        `;
  return {
    sql,
    params: [...baseParams, ...f.params],
    gucs: [{ name: "pg_bigm.similarity_limit", value: String(CJK_BIGM_CANDIDATE_FLOOR) }],
  };
}

/**
 * PostgreSQL implementation of RagDatabase.
 * Uses parameterized SQL for all queries — always includes WHERE tenant_id = ?.
 * Requires pgvector and pg_trgm. Optionally uses pg_bigm for CJK keyword search.
 *
 * The vector leg uses the `<=>` cosine operator (IVFFlat or, with migration 010,
 * VectorChord vchordrq — identical SQL). The FTS leg is delegated to a pluggable
 * FtsStrategy (TsvectorFts default; Bm25Fts for pg_textsearch BM25).
 */
export class PostgresRagDatabase implements RagDatabase {
  private txProvider: TransactionProvider;
  private cjk: boolean;
  private fts: FtsStrategy;
  private table: string;
  /** Set only for a non-default table. */
  private store?: StoreTable;
  private ivfflatProbes: number;
  private ivfflatIterativeScan: IvfflatIterativeScan;
  private ivfflatMaxProbes?: number;
  private manageTransaction: boolean;
  private segmenter?: Segmenter;
  private embeddingDimensions?: number;
  private pgContext: PgContext;
  private delegates: PgDelegates;

  constructor(txProvider: TransactionProvider, options?: PostgresRagDatabaseOptions) {
    this.txProvider = txProvider;
    this.cjk = options?.cjk ?? false;
    this.fts = options?.fts ?? new TsvectorFts();
    this.table = assertIdentifier(options?.table ?? DEFAULT_TABLE);
    const indexPrefix = assertIdentifier(options?.indexPrefix ?? DEFAULT_INDEX_PREFIX);
    if (this.table === DEFAULT_TABLE && indexPrefix !== DEFAULT_INDEX_PREFIX) {
      throw new Error(`indexPrefix "${indexPrefix}" needs a custom table (set the table option)`);
    }
    if (this.table !== DEFAULT_TABLE) {
      if (options?.indexPrefix === undefined) {
        throw new Error(`indexPrefix is required with the table "${this.table}"`);
      }
      if (this.fts.supportsCustomTable !== true) {
        throw new Error(
          `The configured FTS strategy does not support the table "${this.table}" ` +
            "(set supportsCustomTable = true once it applies FtsContext.store).",
        );
      }
      this.store = { table: this.table, indexPrefix };
    }
    this.ivfflatProbes = options?.ivfflatProbes ?? DEFAULT_IVFFLAT_PROBES;
    if (!(Number.isInteger(this.ivfflatProbes) && this.ivfflatProbes > 0)) {
      throw new Error(`ivfflatProbes must be a positive integer (got ${this.ivfflatProbes})`);
    }
    this.ivfflatIterativeScan = options?.ivfflatIterativeScan ?? "off";
    if (!IVFFLAT_ITERATIVE_SCAN_MODES.includes(this.ivfflatIterativeScan)) {
      throw new Error(
        `ivfflatIterativeScan must be "off" or "relaxed_order" (got ${String(this.ivfflatIterativeScan)})`,
      );
    }
    const maxProbes = options?.ivfflatMaxProbes;
    if (maxProbes !== undefined && !(Number.isInteger(maxProbes) && maxProbes > 0)) {
      throw new Error(`ivfflatMaxProbes must be a positive integer (got ${maxProbes})`);
    }
    this.ivfflatMaxProbes = maxProbes;
    this.manageTransaction = options?.manageTransaction ?? true;
    this.segmenter = options?.segmenter;
    const dims = options?.embeddingDimensions;
    if (dims !== undefined && !(Number.isInteger(dims) && dims > 0)) {
      throw new Error(`embeddingDimensions must be a positive integer (got ${dims})`);
    }
    this.embeddingDimensions = dims;
    this.delegates = {
      buildHybridVectorLegSql,
      vectorSearch: pgVectorSearch,
      deleteOlderThan: pgDeleteOlderThan,
      exportVectors: pgExportVectors,
      ...options?.delegates,
    };
    this.pgContext = {
      txProvider: this.txProvider,
      table: this.table,
      manageTransaction: this.manageTransaction,
      runTuned: (client, gucs, sql, params) => this.runTuned(client, gucs, sql, params),
      vectorGucs: () => this.vectorGucs(),
      iterative: this.ivfflatIterativeScan !== "off",
      checkEmbedding: (embeddingStr) => this.checkEmbedding(embeddingStr),
    };
  }

  /** Reject an "[a,b,..]" vector literal whose length differs from embeddingDimensions (if set). */
  private checkEmbedding(embeddingStr: string): void {
    if (this.embeddingDimensions === undefined) return;
    const inner = embeddingStr.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
    const actual = inner === "" ? 0 : inner.split(",").length;
    if (actual !== this.embeddingDimensions) {
      throw new Error(
        `Embedding dimension mismatch: expected ${this.embeddingDimensions}, got ${actual}`,
      );
    }
  }

  /** Vector-leg planner GUCs: probes, plus iterative_scan/max_probes when iterative. */
  private vectorGucs(): Array<{ name: string; value: string }> {
    const gucs = [{ name: "ivfflat.probes", value: String(this.ivfflatProbes) }];
    if (this.ivfflatIterativeScan !== "off") {
      gucs.push({ name: "ivfflat.iterative_scan", value: this.ivfflatIterativeScan });
      // Without a cap, a filter matching (almost) nothing makes the iterative scan walk the
      // whole index. Default to 4x the base probes; an explicit ivfflatMaxProbes wins.
      const maxProbes = this.ivfflatMaxProbes ?? 4 * this.ivfflatProbes;
      gucs.push({ name: "ivfflat.max_probes", value: String(maxProbes) });
    }
    return gucs;
  }

  /** True when the configured FTS strategy can apply attribute filters (the other legs always can). */
  get supportsAttributeFilters(): boolean {
    return this.fts.supportsAttributeFilters === true;
  }

  /** The vector-only SQL applies attribute filters through buildFilters, whatever the FTS strategy. */
  readonly supportsVectorAttributeFilters = true;

  async hybridSearch(params: HybridSearchParams): Promise<{
    vectorRows: RankedCandidate[];
    keywordRows: RankedCandidate[];
    ftsRows: RankedCandidate[];
  }> {
    // Fail closed: never run a filtered search where one leg would ignore the filter.
    if (params.attributeFilter && !this.supportsAttributeFilters) {
      throw new AttributeFiltersUnsupportedError(
        "The configured FTS strategy does not support attribute filters " +
          "(set supportsAttributeFilters = true once it applies FtsContext.attributeFilter).",
      );
    }

    if (!(params.skipLegs ?? []).includes("vector")) this.checkEmbedding(params.embeddingStr);

    const useBigm =
      this.cjk &&
      CJK_LANGUAGE_SET.has(params.language) &&
      !this.segmenter?.segmentsLanguage(params.language);

    // Run all 3 legs in parallel with separate connections for true concurrency.
    // Fail-fast is intentional: if any leg fails (e.g. pg_bigm not installed, a missing
    // partial index, a dropped connection) the whole search fails rather than returning
    // partial/degraded results. We use allSettled (not Promise.all) so every leg settles
    // before we raise — Promise.all rejects on the first failure and abandons the sibling
    // legs mid-query on their reserved connections, which hangs a consumer's connection cleanup.
    // A leg the pipeline disabled (weight 0) returns no rows and takes no connection.
    const skip = new Set(params.skipLegs ?? []);
    const none = Promise.resolve([] as RankedCandidate[]);
    const settled = await Promise.allSettled([
      // --- Vector leg (IVFFlat or vchordrq — identical SQL) ---
      skip.has("vector")
        ? none
        : this.txProvider.withConnection(async (client) => {
            // SQL (plain or iterative MATERIALIZED form) comes from buildHybridVectorLegSql. Probe
            // more than the IVFFlat default of 1 cell for usable recall: SET LOCAL can't take a bind
            // param, so GUCs go through set_config(..., is_local => true) in runTuned. No-op for the
            // migration-010 vchordrq index, which ignores ivfflat.* GUCs.
            const leg = this.delegates.buildHybridVectorLegSql(
              params,
              this.pgContext.iterative,
              this.table,
            );
            const rows = await this.runTuned(client, this.vectorGucs(), leg.sql, leg.params);
            return rows.map(toRankedCandidate);
          }),

      // --- Keyword leg (pg_trgm word-similarity, or pg_bigm query-bigram coverage for CJK) ---
      skip.has("keyword")
        ? none
        : this.txProvider.withConnection(async (client) => {
            const leg = useBigm
              ? buildBigmCoverageKeywordSql(params, this.table)
              : buildTrigramKeywordSql(params, this.table);
            const rows = await this.runTuned(client, leg.gucs, leg.sql, leg.params);
            return rows.map(toRankedCandidate);
          }),

      // --- FTS leg (pluggable strategy) ---
      skip.has("fts")
        ? none
        : this.txProvider.withConnection((client) =>
            this.fts.search(client, {
              tenantId: params.tenantId,
              query: params.query,
              synonyms: params.synonymLookup,
              language: params.language,
              candidateLimit: params.candidateLimit,
              sourceTypes: params.sourceTypes,
              sourceIds: params.sourceIds,
              languages: params.languages,
              attributeFilter: params.attributeFilter,
              ...(this.store && { store: this.store }),
            }),
          ),
    ]);

    // Raise after every leg has settled (so none is left in flight). Report each failed leg
    // by name, carrying the original errors in AggregateError.errors for inspection.
    const legNames = ["vector", "keyword", "fts"] as const;
    const failures = settled.flatMap((r, i) =>
      r.status === "rejected" ? [{ name: legNames[i], reason: r.reason }] : [],
    );
    if (failures.length > 0) {
      const detail = failures
        .map((f) => `${f.name}: ${f.reason instanceof Error ? f.reason.message : String(f.reason)}`)
        .join("; ");
      throw new AggregateError(
        failures.map((f) => f.reason),
        `hybridSearch: ${failures.length} of ${settled.length} search legs failed (${detail})`,
      );
    }

    const [vectorRows, keywordRows, ftsRows] = settled.map(
      (r) => (r as PromiseFulfilledResult<RankedCandidate[]>).value,
    );
    return { vectorRows, keywordRows, ftsRows };
  }

  /** Apply all GUCs in ONE round trip (names are trusted constants; values are bound in order). */
  private async applyGucs(
    client: SqlClient,
    gucs: Array<{ name: string; value: string }>,
  ): Promise<void> {
    if (gucs.length === 0) return;
    const calls = gucs.map((g, i) => `set_config('${g.name}', $${i + 1}, true)`).join(", ");
    await client.query(
      `SELECT ${calls}`,
      gucs.map((g) => g.value),
    );
  }

  /**
   * Run a SELECT with planner GUCs applied transaction-locally. `SET LOCAL` is a utility
   * statement that cannot take a bind parameter, so values are applied via set_config(name,
   * value, is_local => true), which is parameterized and scoped to the wrapping transaction.
   * The GUC *name* is a trusted constant (never user input — same safety basis as the BM25 index
   * name) so it is inlined as a literal; only the *value* is bound. Wrapping in BEGIN/COMMIT is
   * what makes "LOCAL" meaningful, and only works when the consumer's withConnection pins all
   * queries in the callback to one connection (the documented contract for the search path;
   * pooled providers must reserve a connection per withConnection — see README).
   *
   * When `manageTransaction` is false the consumer's withConnection already opened an interactive
   * transaction (e.g. postgres.js withTenantSql's `SET LOCAL app.current_tenant_id`), so we do NOT
   * emit BEGIN/COMMIT (a nested BEGIN warns and the inner COMMIT would end the consumer's tenant
   * transaction early). The set_config(..., is_local => true) stays transaction-local relative to
   * that ambient transaction. On error we rethrow WITHOUT a ROLLBACK — issuing one would abort the
   * consumer's whole interactive transaction (its SET LOCAL + any prior work); rollback is theirs.
   */
  private async runTuned(
    client: SqlClient,
    gucs: Array<{ name: string; value: string }>,
    sql: string,
    params: unknown[],
  ): Promise<Record<string, unknown>[]> {
    // In ambient-transaction mode the GUCs (still is_local=true) are scoped to the consumer's
    // transaction and we issue no transaction control of our own.
    return withTransaction(client, this.manageTransaction, async () => {
      await this.applyGucs(client, gucs);
      return client.query<Record<string, unknown>>(sql, params);
    });
  }

  /**
   * Build the batch INSERT statement + flattened params for one chunk array. Shared by
   * insertChunks and replaceSource so the placeholder/offset math and the $N::vector cast live
   * in exactly one place. Call it through insertBatches: an empty array would emit `VALUES `
   * with no rows, and more than INSERT_BATCH_SIZE chunks exceed the parameter limit. The embedding is serialized to a pgvector literal (`[a,b,c]`).
   */
  private buildInsert(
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
      attributes?: string;
    }>,
  ): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    const valueClauses: string[] = [];

    for (const chunk of chunks) {
      const offset = params.length;
      const embeddingStr = `[${chunk.embedding.join(",")}]`;
      params.push(
        tenantId,
        chunk.sourceType,
        chunk.sourceId,
        chunk.chunkIndex,
        chunk.content,
        chunk.language,
        embeddingStr,
        chunk.metadata,
        chunk.contentNormalized,
        chunk.attributes ?? "[]",
      );
      valueClauses.push(
        `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}::vector, $${offset + 8}, $${offset + 9}, $${offset + 10}::text::jsonb)`,
      );
    }

    return {
      sql: `INSERT INTO ${this.table} (tenant_id, source_type, source_id, chunk_index, content, language, embedding, metadata, content_normalized, attributes)
         VALUES ${valueClauses.join(", ")}`,
      params,
    };
  }

  /** One INSERT per INSERT_BATCH_SIZE chunks; the caller makes several of them atomic. */
  private async insertBatches(
    client: SqlClient,
    tenantId: string,
    chunks: Parameters<RagDatabase["insertChunks"]>[1],
  ): Promise<void> {
    for (let i = 0; i < chunks.length; i += INSERT_BATCH_SIZE) {
      const { sql, params } = this.buildInsert(tenantId, chunks.slice(i, i + INSERT_BATCH_SIZE));
      await client.query(sql, params);
    }
  }

  async insertChunks(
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
      attributes?: string;
    }>,
  ): Promise<void> {
    if (chunks.length === 0) return;
    this.checkChunkEmbeddings(chunks);

    return this.txProvider.withConnection(async (client) => {
      // A single statement is atomic by itself; only several need a transaction of our own.
      const ownTransaction = this.manageTransaction && chunks.length > INSERT_BATCH_SIZE;
      await withTransaction(client, ownTransaction, () =>
        this.insertBatches(client, tenantId, chunks),
      );
    });
  }

  /**
   * Atomically replace a source's chunks: DELETE the source's existing rows then INSERT the new
   * ones in one transaction, pinned to one connection. Re-indexing routes through this so a failed
   * INSERT rolls the DELETE back rather than leaving the source with zero chunks — the old data
   * gone and the new data never landed.
   *
   * Honors `manageTransaction` exactly like runTuned. By default we own the BEGIN/COMMIT (ROLLBACK
   * on error). When it is false the consumer's withConnection already opened an interactive
   * transaction (e.g. postgres.js withTenantSql's `SET LOCAL app.current_tenant_id` for RLS): we
   * run DELETE+INSERT inside that ambient transaction and rethrow on error WITHOUT our own
   * BEGIN/COMMIT/ROLLBACK. Atomicity still holds — a thrown INSERT propagates and the consumer's
   * transaction rolls the DELETE back; issuing our own COMMIT would end their transaction (and
   * discard SET LOCAL) mid-index, and our own ROLLBACK would abort their whole transaction.
   */
  async replaceSource(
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
      attributes?: string;
    }>,
  ): Promise<void> {
    this.checkChunkEmbeddings(chunks);
    return this.txProvider.withConnection(async (client) => {
      const runReplace = async () => {
        await client.query(
          `DELETE FROM ${this.table} WHERE tenant_id = $1 AND source_type = $2 AND source_id = $3`,
          [tenantId, sourceType, sourceId],
        );
        await this.insertBatches(client, tenantId, chunks);
      };

      // Ambient-transaction mode: run inside the consumer's open transaction, no control of our own.
      await withTransaction(client, this.manageTransaction, runReplace);
    });
  }

  private checkChunkEmbeddings(chunks: Array<{ embedding: number[] }>): void {
    if (this.embeddingDimensions === undefined) return;
    for (const c of chunks) this.checkEmbedding(`[${c.embedding.join(",")}]`);
  }

  /** Vector-only / reference search (delegates to pgVectorSearch). */
  vectorSearch(p: VectorSearchParams): Promise<RankedCandidate[]> {
    return this.delegates.vectorSearch(this.pgContext, p);
  }

  /** Batched delete of old rows for the given source types (delegates to pgRetention). */
  deleteOlderThan(p: DeleteOlderThanParams): Promise<number> {
    return this.delegates.deleteOlderThan(this.pgContext, p);
  }

  /** Keyset-paged export of stored vectors (delegates to pgExport). */
  exportVectors(p: ExportVectorsParams): Promise<ExportRow[]> {
    return this.delegates.exportVectors(this.pgContext, p);
  }

  async deleteBySource(tenantId: string, sourceType: string, sourceId: string): Promise<void> {
    return this.txProvider.withConnection(async (client) => {
      await client.query(
        `DELETE FROM ${this.table} WHERE tenant_id = $1 AND source_type = $2 AND source_id = $3`,
        [tenantId, sourceType, sourceId],
      );
    });
  }
}

# Knowledge Agents: exact type contracts (T0 writes these)

## §1 src/types.ts
<!-- no-check -->
```ts
export type LegName = "vector" | "keyword" | "fts";
// RagResult += chunkIndex?: string; legScores?: Partial<Record<LegName, number>>; legRanks?: Partial<Record<LegName, number>>;
// RankedCandidate += chunkIndex?: string;
export type ReferenceMode = "all" | "mean" | "first";
export interface VectorSearchParams {
  tenantId: string;
  embeddingStr?: string; // exactly one of embeddingStr / reference
  reference?: { sourceType: string; sourceId: string; chunkIndex?: string; mode: ReferenceMode };
  excludeSelf?: "source" | "chunk"; // reference only
  limit: number; minScore: number;
  sourceTypes?: string[]; sourceIds?: string[]; languages?: string[];
  attributeFilter?: ValidatedFilter;
}
export interface VectorSearchOptions { topK?: number; vectorMinScore?: number; sourceTypes?: string[]; sourceIds?: string[]; languages?: string[]; filter?: FilterExpression }
export interface SourceReference { sourceType: string; sourceId: string; chunkIndex?: string; reference?: ReferenceMode }
export interface SimilarToOptions extends VectorSearchOptions { excludeSelf?: boolean | "source" | "chunk" }
export type VectorReference = { vector: number[] } | SourceReference;
export interface NearDuplicateOptions { threshold: number; limit?: number; sourceTypes?: string[]; filter?: FilterExpression }
export interface NearDuplicate { sourceType: string; sourceId: string | null; score: number; chunkIndex?: string; content: string; metadata: Record<string, string> }
export interface DeleteOlderThanParams { tenantId: string; sourceTypes: string[]; olderThan: Date; batchSize: number }
export interface ExportVectorsParams { tenantId: string; sourceTypes?: string[]; createdAfter?: Date; createdBefore: Date; after?: { createdAt: string; id: string }; limit: number }
export interface ExportRow { id: string; sourceType: string; sourceId: string | null; chunkIndex: string; embedding: number[]; metadata: Record<string, string>; createdAt: Date; createdAtText: string }
export interface ExportPage { rows: Array<Omit<ExportRow, "createdAtText">>; nextCursor: string | null }
export interface ExportVectorsOptions { sourceTypes?: string[]; createdAfter?: Date; createdBefore: Date; pageSize?: number; cursor?: string }
export interface VectorQueryDeps { tenantId: string; db: RagDatabase; logger: RagLogger; filterLimits?: Partial<FilterLimits> }
```

## §2 src/interfaces.ts — RagDatabase optional members
<!-- no-check -->
```ts
vectorSearch?(p: VectorSearchParams): Promise<RankedCandidate[]>;
deleteOlderThan?(p: DeleteOlderThanParams): Promise<number>; // total rows deleted
exportVectors?(p: ExportVectorsParams): Promise<ExportRow[]>;
```

## §3 src/adapters/pgContext.ts
<!-- no-check -->
```ts
export interface PgContext {
  txProvider: TransactionProvider;
  manageTransaction: boolean;
  /** PostgresRagDatabase.runTuned, bound. */
  runTuned(client: SqlClient, gucs: Array<{ name: string; value: string }>, sql: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  /** The vector-leg GUC list (probes, + iterative_scan/max_probes when iterative). */
  vectorGucs(): Array<{ name: string; value: string }>;
  iterative: boolean;
  /** Throws when embeddingDimensions is set and the "[a,b,..]" literal has another length. */
  checkEmbedding(embeddingStr: string): void;
}
```

## §4 src/errors.ts
`CapabilityUnsupportedError(capability: string)` message: `RagDatabase does not support <capability>`. `ReferenceNotFoundError(sourceType, sourceId, chunkIndex?)`. `InvalidCursorError(reason: string)`. Each sets `.name` to its class name. All of §1–§4 re-exported from `src/index.ts`, plus the new public functions/classes of T1–T11 once they exist (T0 exports types only).

## §5 Behavior rules (all tasks)
- Vector-only result score = cosine similarity; `vectorMinScore` default 0; `excludeSelf: true` = `"source"`, default `"source"` for `similarTo`.
- Reference SQL: `ref` CTE (tenant-scoped); outer `SELECT r.ref_count, h.* FROM (SELECT count(*) AS ref_count FROM ref) r LEFT JOIN LATERAL (...) h ON true`; ref_count 0 → ReferenceNotFoundError; a single row with null id → []. "all" = LATERAL nearest-neighbour per ref chunk, keep max score per hit row; "mean" = `avg(embedding)`; "first" = chunk `'0'`; explicit chunkIndex binds that chunk.
- Export: keyset `(created_at, id) > ($a::timestamptz, $b::uuid)`, `created_at < createdBefore`, `created_at >= createdAfter`, `ORDER BY created_at, id`, `created_at::text AS created_at_text`. Cursor = base64url JSON `{v:1,c,i,w}`; window key = `${createdAfter?.toISOString() ?? ""}|${createdBefore.toISOString()}|${sorted sourceTypes joined ","}`.
- Page size default 1000, valid 1–10000 integer; retention batch default 5000, valid 1–50000 integer; out of range throws (no clamp).
- Rerank put-back key: `${sourceType}\u0000${sourceId}\u0000${chunkIndex}`; skipped when chunkIndex is undefined.

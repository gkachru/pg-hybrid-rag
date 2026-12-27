# Contracts: stored pipeline configs, registry and stores

Shared by every task of the [plan](2026-12-27-pipeline-configs.md). Copy names and shapes exactly. ESM imports end in `.js`.

## §1 Table names (`src/adapters/tableName.ts`)

<!-- no-check -->
```ts
export const DEFAULT_TABLE = "rag_documents";
export const DEFAULT_INDEX_PREFIX = "idx_rag_";
/** A documents table and the prefix of its index names. */
export interface StoreTable { table: string; indexPrefix: string }
/** Returns `name` when it matches /^[a-z_][a-z0-9_]{0,62}$/, else throws Error naming the value. */
export function assertIdentifier(name: string): string;
```

Every place that inlines a table or index name calls `assertIdentifier` first. With the default table the SQL text is byte-for-byte what 0.7.5 produced.

## §2 Additions to `src/interfaces.ts`

- `FtsContext.store?: StoreTable`: set only for a non-default table.
- `FtsStrategy.readonly supportsCustomTable?: boolean`: absent means unsupported.
- `export interface TextChunker { chunk(text: string, metadata: Record<string, string>): Chunk[] | Promise<Chunk[]> }`

## §3 Errors (`src/errors.ts`; `.name` equals the class name)

| Class | Constructor | Message |
|---|---|---|
| `ConfigValidationError` | `(issues: Array<{ path: string; message: string }>)`, exposes `issues` | `Invalid pipeline config: <path>: <message>; ...` |
| `UnknownProviderError` | `(kind: string, type: string, registered: string[])` | `No <kind> named "<type>" is registered. Registered: a, b` (`none` when empty) |
| `StoreError` | `(store: string, reason: string)`, exposes `store` | `Store "<store>": <reason>` |
| `ConfigNotFoundError` | `(tenantId: string, name: string, version?: number)` | `No active config "<name>" for tenant <tenantId>`, or `No version <n> of config "<name>" for tenant <tenantId>` |

## §4 Config types (`src/config/types.ts`, types only)

<!-- no-check -->
```ts
export interface Connection { baseUrl: string; apiKey?: string }
export type ConnectionSource =
  | Record<string, Connection>
  | ((name: string) => Connection | Promise<Connection>);

export interface ProviderMap {
  embedder: EmbeddingProvider; chunker: TextChunker; reranker: RerankerProvider;
  normalizer: Normalizer; segmenter: Segmenter; fts: FtsStrategy;
  filterModel: FilterModelProvider; languageDetector: LanguageDetector; queryTranslator: QueryTranslator;
}
export type ProviderKind = keyof ProviderMap;
export interface ProviderRef { type: string; connection?: string; options?: Record<string, unknown> }
export interface ProviderContext { connection?: Connection; segmenter?: Segmenter; logger?: RagLogger }
export interface ProviderDefinition<K extends ProviderKind, O = unknown> {
  /** Validates options; throws an Error naming the bad option. */
  parse(options: Record<string, unknown>): O;
  create(options: O, ctx: ProviderContext): ProviderMap[K] | Promise<ProviderMap[K]>;
  /** Options that affect stored data. Omitted: all of them. */
  dataOptions?: readonly string[];
  /** True when a config must name a connection. */
  requiresConnection?: boolean;
}
export interface StoreProviders { embedder: ProviderRef; normalizer?: ProviderRef; segmenter?: ProviderRef }
export interface StoreFeatures { rls: boolean; forceRls: boolean; cjk: boolean; bm25: boolean; vectorchord: boolean }
export interface StoreRecord {
  name: string; tableName: string; dimensions: number; providers: StoreProviders;
  status: "loading" | "ready"; schemaVersion: number;
}
/** RagSearchOptions that can be saved; vectorMinScore is required. */
export type SearchDefaults = Omit<RagSearchOptions, "normalizer" | "sourceIds" | "filter">;
export interface PipelineConfig {
  schemaVersion: 1;
  store: string;
  database?: { fts?: ProviderRef; ivfflatProbes?: number; ivfflatIterativeScan?: "off" | "relaxed_order"; ivfflatMaxProbes?: number };
  index: { chunker: ProviderRef; attributeLimits?: Partial<AttributeLimits> };
  search: {
    reranker?: ProviderRef; filterModel?: ProviderRef; languageDetector?: ProviderRef; queryTranslator?: ProviderRef;
    stopWords?: boolean; synonyms?: boolean; // default true
    filterLimits?: Partial<FilterLimits>;
    filterTimeoutMs?: number; languageDetectionTimeoutMs?: number; queryTranslationTimeoutMs?: number;
    defaults: SearchDefaults & { vectorMinScore: number };
  };
}
export interface PipelineConfigVersion {
  tenantId: string; name: string; version: number; config: PipelineConfig; active: boolean; createdAt: Date;
}
```

## §5 Stores

- Name: `^[a-z][a-z0-9_]{0,29}$`, not `default`. Table `rag_documents_<name>`, index prefix `rs_<name>_`. The `default` store is `rag_documents` with prefix `idx_rag_`.
- **Features are read from the Postgres catalog for `rag_documents`, never from `_rag_migrations`:** `relrowsecurity`, `relforcerowsecurity`, and whether `idx_rag_content_bigm`, `idx_rag_bm25_en` and `idx_rag_embedding_vchordrq` exist (`to_regclass`).
- Table layout = `rag_documents` after migration 024 without the vector index: same columns, defaults, btree/GIN indexes, the `rag_documents_tsvector_trigger()` trigger, plus the bigm/BM25 indexes and RLS policy (022 form) when the feature is on. An index `idx_rag_X` becomes `rs_<name>_X`.
- `create()`: one transaction: `pg_advisory_xact_lock(hashtext($1))` on `pg-hybrid-rag:store:<name>`, read the row, then DDL, RLS, grants, INSERT. Same definition: return the row. Different: `StoreError`. A table that exists without a row: `StoreError`.
- `finalize()`: same lock; `ANALYZE`; `reltuples` from `pg_class`; 0 rows without `allowEmpty`: `StoreError`; build index; set `ready`. Already ready: return it. `lists` = `max(100, ceil(rows/1000))` up to 1,000,000 rows, then `ceil(sqrt(rows))`. With `vectorchord`: `vchordrq`, no `lists`.
- `adopt()`: checks `dimensions` against the column's `atttypmod`; inserts `default` as `ready`. Repeat with the same definition returns it.
- `update()`: provider refs only. A changed `type`, a changed data option, or an added/removed provider: `StoreError`.
- `grantTo` roles pass `assertIdentifier`, are double-quoted, and get `SELECT, INSERT, UPDATE, DELETE` on the table and `SELECT` on `rag_stores`.
- `manageTransaction: false` means the provider already opened a transaction.

## §6 Tables (025, 026)

`rag_stores(name TEXT PK, table_name TEXT UNIQUE NOT NULL, dimensions INTEGER NOT NULL, config JSONB NOT NULL, status TEXT NOT NULL CHECK (status IN ('loading','ready')), schema_version INTEGER NOT NULL, created_at, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`

`rag_pipeline_configs(tenant_id UUID, name TEXT, version INTEGER, store TEXT NOT NULL REFERENCES rag_stores(name), config JSONB NOT NULL, active BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (tenant_id, name, version))` and `UNIQUE INDEX idx_rag_pipeline_configs_active ON (tenant_id, name) WHERE active`.

026: ENABLE, FORCE and the 022-form policy on `rag_pipeline_configs`. JSONB is bound as `$n::text::jsonb` and read as an object or a JSON string (driver-dependent).

## §7 Behavior rules

- `searchDefaults` set: drop `undefined` call options, then `{...DEFAULTS, ...searchDefaults, ...call}`. A call `languages` first removes stored `language`, `languages`, `fallbackLanguages`, `minMatch`, `fallbackMinMatch`; a call `fallbackLanguages` removes stored `languages`. Not set: exactly today's merge.
- Config checks at `save()`: unknown keys, types, ranges; provider types registered and options parse; `rerank` needs `reranker`; `autoFilter` needs `filterModel`; `language: "auto"` needs `languageDetector`; `fallbackLanguages` needs `minMatch` and excludes `languages`; `requiresConnection` needs `connection`. All issues are collected, each with a JSON path such as `search.reranker.options.model`.
- `activate()`: store exists and is `ready`; `fts.type: "bm25"` needs the BM25 feature. Deactivate then activate in one transaction under `pg_advisory_xact_lock` on `pg-hybrid-rag:config:<tenantId>:<name>`; `save()` takes the same lock to assign `max(version)+1`.
- Built-in provider options never accept `apiKey` or `baseUrl`; the message says to use a connection.
- Factory: `txProvider` is a provider or `(tenantId) => provider`. Providers are cached by kind + JSON of the ref (+ segmenter ref for chunkers); loaded pipelines by tenant, name, version. A failed build is not cached. Active version and store rows: TTL `cacheTtlMs`, default 30,000. `cjk` comes from the database feature, `embeddingDimensions` from the store.

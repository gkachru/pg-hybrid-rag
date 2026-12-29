# Changelog

## Unreleased

### Changed

- `CachingStopWordsLoader` and `CachingSynonymLoader` share a pending load for up to 10 seconds.
  After that the next search starts its own, so one hung query no longer blocks every later search
  for the tenant. Rows are cached only once `withConnection` has succeeded.

## 0.8.1

### Added

- `LlamaCppReranker` accepts an array of `baseUrl`s and splits each search's candidates evenly
  between the servers. In a saved config, set `replicaUrls` on the connection. Other built-in
  providers refuse a connection with `replicaUrls`; a custom one accepts it with `supportsReplicas`.
  The type of `LlamaCppRerankerConfig.baseUrl` is now `string | readonly string[]`.
- `rerankVectorGap` search option: rerank only candidates whose vector score is within this distance
  of the best one, and skip the reranker when only one is. Off by default; `null` turns off a saved
  gap for one search.

### Changed

- When one of `TeiReranker`'s parallel requests fails, the others are aborted.

### Fixed

- `searchByVector` with `ivfflatIterativeScan: "relaxed_order"` could return results out of order.
- `PipelineConfigStore`: concurrent saves of one config no longer fail when the database defaults to
  repeatable read. Its transaction now sets `READ COMMITTED`, as `StoreManager` does, so a provider
  that opens its own transaction must pass `manageTransaction: false`.
- With `Bm25Fts`, a multi-word synonym key without synonyms no longer hides the synonyms of its
  single words.

## 0.8.0

### Added

- Stored pipeline configs: `PipelineConfigStore` saves versioned per-tenant index and search configs
  in Postgres, and `PipelineFactory` builds a matching indexer and search pipeline from a tenant ID
  and a config name. Activating an older version rolls back.
- Provider registry: `createDefaultRegistry()`; an app registers its own implementations by name.
- Stores: `StoreManager` creates one documents table per embedding model (`create`, `finalize`,
  `adopt`, `update`, `get`), so one database can hold models with different dimensions. `finalize`
  turns off `statement_timeout`, raises `maintenance_work_mem` up to 1024 MB for an IVFFlat build,
  and takes `maintenanceWorkMemMb`. `StoreManager` runs as the owner of `rag_stores`.
- `PipelineFactory.load(..., { fresh: true })` reads the config and store rows from the database.
  Use it for indexing and deleting.
- `ProviderDefinition` members `check` and `requiresFeature`.
- `LlamaCppReranker` for `llama-server --reranking`. It converts llama.cpp's raw scores to 0 to 1.
- `CohereCompatibleReranker` and `TeiReranker`. `TeiReranker` splits large inputs into requests of
  `batchSize` (default 8). Timeouts are not retried, redirects are refused, responses are limited
  to 10 MB and error bodies to 1 KB.
- Limits on saved configs and connections: see the pipeline config reference. For example, `overlap`
  (default 75) is at most half of the chunk size. `activate` and the first `load` validate again.
- `recommendForLanguage` returns `keywordMinScore`: `0.6` for Thai, `0.35` for other languages. The
  search default stays `0.35`.
- Saved configs can set `index.attributeLimits` and `search.filterLimits`.
- Optional `table` on `PostgresRagDatabase` and `CachingMetadataCatalog`, `chunker` and
  `indexText()` on `RagIndexer`, and `searchDefaults` on `RagPipeline`.
- Migrations 025 (`rag_stores`, `rag_pipeline_configs`) and 026 (RLS, only with `rls`: tenant
  isolation on configs, and `rag_stores` writable only by its owner). `ragMigrate` then applies
  newly enabled features to every store table, and still tries to when a migration fails. When
  `rag_documents` has RLS, it also applies the 026 rules without the `rls` option.

### Changed

- Migration 027 replaces the trigger function `rag_documents_tsvector_trigger()` so that it casts
  the language to `text`. No rows are rewritten.
- `insertChunks` and `replaceSource` accept more than 6,553 chunks, using several statements in one
  transaction. `insertChunks` then needs `withConnection` to pin one connection.

### Security

- Up to 0.7.5, an API key or a URL password could appear in error messages of
  `OpenAiCompatibleEmbedder`, `OpenAiCompatibleTranslator` and `OpenAiCompatibleFilterModel` in
  three cases: a line break inside the key (on Node), a service that echoes the key, and credentials
  in the URL. Search your logs for `is an invalid header value` and `Embedding API error` (also
  `Translator API error` and `Filter model API error`), and rotate any key found there.
- These errors no longer contain the key, the URL or a `cause`. They keep the error name and the
  system error code, and service replies are cut to 4 KB. The adapters also hide the key and URL
  from `util.inspect` and `JSON.stringify`.

### Upgrade notes for existing clients

Stores and configs are optional. On PostgreSQL 13 and 14, and databases upgraded from them, run
`REVOKE CREATE ON SCHEMA public FROM PUBLIC`.

| Your setup | Effect of upgrading |
|---|---|
| Uses the classes directly | No new required option, and the same search and insert SQL on `rag_documents` up to 6,553 chunks. Adapter error messages change (see Security) |
| Runs `ragMigrate` | Two new empty tables, and 027 replaces the trigger function. No rows are rewritten, no backfill, no long lock |
| Applies the SQL files with your own tool | Apply 027. 025 and 026 are needed only to use stores and configs |
| Custom `RagDatabase`, embedder, reranker or chunker | None. Those interfaces do not change |
| Custom `FtsStrategy` | None on `rag_documents`; declare `supportsCustomTable` to use it with another store |
| Old and new library versions on one migrated database | Both work; old versions never read the new tables |

A `^0.7.x` range does not pick up 0.8.0 automatically.

## 0.7.5

### Added

- Ordered language fallback: `search(query, { fallbackLanguages, minMatch, fallbackMinMatch })`
  searches the query's language, then each fallback, and returns the results of the first language
  with a match at or above the threshold. No schema or SQL changes.
- `language: "auto"` with a pluggable `LanguageDetector` (`languageDetector`,
  `languageDetectionTimeoutMs`). `EldLanguageDetector` wraps the `eld` package, which you install.
- Optional `QueryTranslator` (`queryTranslator`, `queryTranslationTimeoutMs`) that translates the
  query for fallback steps, with a 1.5 second deadline per translation by default.
  `OpenAiCompatibleTranslator` is included.
- `SearchDiagnostics.languageFallback`: detected language, languages tried with their top scores,
  and the one that answered.

### Documentation

- New tutorial: search a multilingual help center. New how-to pages and sections: troubleshooting,
  language fallback with starting thresholds, sending multilingual results to an LLM, and when to
  use BM25.

### Behavior notes

- `language: "auto"` is now reserved: it throws without `fallbackLanguages`. Searches that do not
  use the new options behave as before.

## 0.7.0

### Added

- Vector-only queries on `RagPipeline`: `searchByVector(vector, options)`, `similarTo(ref, options)`
  (reference mode `all` / `mean` / `first`, `excludeSelf`) and `findNearDuplicates(ref, options)`.
  Each needs an adapter that implements `RagDatabase.vectorSearch`; otherwise it throws
  `CapabilityUnsupportedError`.
- `RagIndexer.index(..., { embeddings })`: supply precomputed vectors, one per chunk.
- `RagIndexer.deleteOlderThan(sourceTypes, olderThan, { batchSize })`: batched retention delete.
- `RagExporter.exportVectors(options)`: keyset-paginated export of stored embeddings with an opaque
  cursor.
- Optional `RagDatabase` members `vectorSearch`, `deleteOlderThan` and `exportVectors`, implemented
  by `PostgresRagDatabase`.
- `RagResult.chunkIndex`, `RagResult.legScores` and `RagResult.legRanks` (per-leg raw scores and
  1-based ranks for the `vector`, `keyword` and `fts` legs), returned by RRF and linear fusion.
- New errors: `CapabilityUnsupportedError`, `ReferenceNotFoundError`, `InvalidCursorError`,
  `RetentionIncompleteError` (a batched delete failed after earlier batches committed; carries
  `deleted`).
- Optional `RagDatabase.supportsVectorAttributeFilters`. The vector-only queries reject a `filter`
  with `AttributeFiltersUnsupportedError` unless the adapter sets it, so a custom adapter that
  ignores `VectorSearchParams.attributeFilter` fails closed. `PostgresRagDatabase` sets it.
- `PostgresRagDatabase` option `embeddingDimensions`: when set, a vector of another length is
  rejected with `Embedding dimension mismatch: expected <n>, got <m>` before any SQL runs, on
  search, `vectorSearch` and insert. It must be a positive integer.
- Migration 023: index on `(tenant_id, source_type, created_at, id)` for the export path and
  `deleteOlderThan`.
- Migration 024: index `idx_rag_tenant_created` on `(tenant_id, created_at, id)` for an export
  with no `sourceTypes`. It adds one more B-tree to maintain on every insert and delete.

### Behavior notes

- The default filter-model system prompt now tells the model to capture every constraint (and add
  none), to combine them with `and`, to express exclusions with `not`, and shows four worked
  examples. Generated filters change for the same query; pass `systemPrompt` to keep the old
  instructions.
- `legScores`, `legRanks` and `chunkIndex` are set on every hybrid result, so exact-equality
  assertions on `RagResult` objects need updating. `legScores` are the raw per-leg scores, not
  normalized; scales differ between legs. They are not set by `searchByVector` or `similarTo`.
- After reranking, the pipeline restores `legScores` and `legRanks` onto reranked results by
  `(sourceType, sourceId, chunkIndex)`. A result without a `chunkIndex`, or one the reranker
  re-keys, does not get them back.
- `index()` with `embeddings` does not call the embedder. The vectors must match the chunk count,
  be finite and share one length.
- `searchByVector` and `similarTo` default `vectorMinScore` to `0`, unlike hybrid `search`
  (`0.8`). They accept `topK` from 1 to 1000 and `vectorMinScore` from -1 to 1; other values,
  and an unknown `excludeSelf`, throw.
- `similarTo` excluding its own source keeps rows of the same source type whose `source_id` is
  NULL. With `PostgresRagDatabase`, a non-UUID `sourceId` throws `ReferenceNotFoundError`.
- `similarTo` with `reference: "all"` (the default) runs one lookup per reference chunk, for at
  most the first 20 chunks in chunk-index order. A longer source is searched by those 20 only;
  `"mean"` covers every chunk in one lookup. `findNearDuplicates` uses `"all"`, so the same cap
  applies.
- Migrations 023 and 024 are plain `CREATE INDEX`, which blocks writes to `rag_documents` while
  they build. On large tables, build `idx_rag_source_created` and `idx_rag_tenant_created` with
  `CREATE INDEX CONCURRENTLY` first, as described in the headers of `sql/023_created_at_index.sql`
  and `sql/024_tenant_created_index.sql`, and check each index is valid.
- Export picks each page from an ordered index scan per source type (or over the whole tenant
  when no type is given) and reads embeddings only for the rows returned.
- `deleteOlderThan` deletes batches in no guaranteed order; every matching row older than the
  cutoff is still deleted.
- A `RagExporter` cursor is tied to its window (`sourceTypes`, `createdAfter`, `createdBefore`).
  Using it with a different window throws `InvalidCursorError`, as does a tampered or oversized
  token. The keyset timestamp is UTC ISO-8601, so cursors work across pooled connections with
  different `DateStyle` / `TimeZone` settings. Default page size 1000, maximum 10000;
  out-of-range values throw.
- `deleteOlderThan` default `batchSize` is 5000, maximum 50000; out-of-range values throw.
  `PostgresRagDatabase.deleteOlderThan` called directly also rejects a non-positive `batchSize`.

### Examples

- `examples/playground.ts` gains two sections:
  - Typed attributes and metadata filters (0.6.0): indexes products with `shop.category`,
    `shop.brand` and `shop.price` attributes, runs explicit filters (`lt` on a decimal price,
    `and` / `not`, `exists: false`), registers catalog keys and prints `describe()`. When a filter
    model is configured, it also runs an `autoFilter` search and prints its diagnostics.
  - Vector tools, export and retention (0.7.0): per-leg scores and ranks, `searchByVector`,
    `similarTo`, `findNearDuplicates` on a copy indexed with precomputed `embeddings`,
    `RagExporter.exportVectors` paging, and `deleteOlderThan`.
- New playground environment variables, documented in `examples/.env.example`:
  - `EMBEDDING_DIMENSIONS` (default 384): passed to `ragMigrate` and `PostgresRagDatabase`.
  - `VECTOR_MIN_SCORE`: the vector-leg floor for the hybrid searches; set about `0.4` for bge-m3.
  - `FILTER_MODEL_BASE_URL`, `FILTER_MODEL`, `FILTER_MODEL_API_KEY`: enable the `autoFilter` demo.
  - `FILTER_TIMEOUT_MS`: sets both the pipeline's `filterTimeoutMs` and the filter model's
    per-request `timeoutMs`. A local model's first call after loading can exceed the defaults.

## 0.6.0

The first release published to npm since 0.2.5.

### Breaking

- With `rls: true`, migration 021 makes the tenant policies apply to the table owner. An
  application that connects as the (non-superuser) owner must set `app.current_tenant_id`, or it
  sees no rows. Superusers and `BYPASSRLS` roles are still exempt.
- Re-indexing text whose last paragraph is split by sentences no longer produces the trailing
  overlap-only chunk, so chunk counts and indexes can differ from earlier versions
  for such sources.

### Added

- Typed, namespaced article attributes: `RagIndexer.index(..., { attributes })`, stored in
  `rag_documents.attributes` and returned as `RagResult.attributes` (`[]` when none). Default
  limits per article: 50 attributes, 20 values per list attribute, 256 characters per string value
  (`DEFAULT_ATTRIBUTE_LIMITS`; override with `RagIndexerConfig.attributeLimits`).
- Explicit metadata filters: `RagSearchOptions.filter` (`and` / `or` / `not` trees of
  `{ ns, key, op, value, type, caseSensitive }` conditions), validated before any embedding or SQL
  work and applied in all three search legs.
- Tenant metadata catalog: `CachingMetadataCatalog` (`register`, `unregister`, `describe`).
- Optional auto-filter: `RagSearchOptions.autoFilter`, `RagPipelineConfig.filterModel` /
  `metadataCatalog`, `OpenAiCompatibleFilterModel`, `RagPipeline.searchWithDiagnostics` and
  `SearchDiagnostics`. Retry without the generated filter when all legs are empty
  (`autoFilterRetryOnEmpty`, default true).
- `RagPipelineConfig.filterTimeoutMs` (default 3000, `0` disables): total deadline for generated-filter
  derivation (catalog `describe()` + model call). On timeout the generated filter is dropped with
  status `"error"` and the search proceeds. `FilterModelContext.signal` is aborted on timeout;
  `OpenAiCompatibleFilterModel` cancels its in-flight request and does not retry after it.
- `OpenAiCompatibleFilterModel` option `maxTokens` (sent as `max_tokens`; omitted when unset).
- `PostgresRagDatabase` options `ivfflatIterativeScan` (`"off"` | `"relaxed_order"`) and
  `ivfflatMaxProbes`.
- Migrations: `017` (`attributes` column + GIN index), `018` (`rag_metadata_registry`), `019`
  (registry RLS, applied only with `{ rls: true }`). 017 and 018 apply by default.
- `RagPipelineConfig.filterLimits` overrides the filter validation limits for explicit and
  generated filters.
- `HybridSearchParams.skipLegs` and the `SearchLeg` type (set by the pipeline for zero-weight legs).
- Migration `020_stop_words_unique.sql` (default): removes duplicate stop words and adds a unique
  index on `(tenant_id, language, word)`.
- Migration `022_rls_empty_tenant.sql` (with `rls: true`): recreates the four tenant policies with
  `NULLIF(current_setting('app.current_tenant_id', true), '')`. After a transaction-local
  `set_config` ends, the setting reads as `''`, which made the `::uuid` cast fail on a pooled
  connection; it now matches no rows, the same as a never-set session.
- Migration `021_force_rls.sql` (with `rls: true`): `FORCE ROW LEVEL SECURITY` on the four tenant
  tables.

### Changed

- Performance: the tsvector FTS, pg_trgm keyword and pg_bigm keyword legs now cast `attributes` to
  text above the `LIMIT` (outer query), so the cast runs on at most `candidateLimit` rows instead of
  every matched row.
- The pg_trgm, pg_bigm and tsvector legs break equal-score ties by
  `source_type, source_id, chunk_index, id`, both before and after the `LIMIT`. Tied rows used to
  come back in physical order, which a schema or data-layout change could reshuffle. Ties now order
  the same way on every run, which can differ from the old order. The vector and BM25 legs are
  unchanged (an extra sort key would stop their index from returning rows in order).
- Performance: with `ivfflatIterativeScan: "relaxed_order"` and no `ivfflatMaxProbes`,
  `ivfflat.max_probes` now defaults to `4 * ivfflatProbes` (40 by default) instead of unbounded. Very
  selective filters may return fewer rows; set `ivfflatMaxProbes` explicitly to raise the cap.
- Performance: the per-leg planner GUCs are applied in a single `set_config` statement (one round trip).
- Performance: the catalog's observed-keys and top-values queries now collapse to distinct
  `(source_type, source_id, attributes)` rows before expanding attributes, instead of expanding every
  chunk row. Results are unchanged; about 25-45% faster on a 100k-row, 5-chunks-per-article corpus.
- `CachingMetadataCatalog.describe` is now stale-while-revalidate: past `ttlMs` it returns the cached
  catalog immediately and refreshes in the background (one refresh at a time; a failed refresh keeps
  the stale entry and is retried by a later call). The first load per tenant, and the first load
  after `register` / `unregister` / `invalidate`, still waits.
- `RagResult` gains a required `attributes: AttributeOutput[]` field. Code that constructs
  `RagResult` values (for example test doubles) must add it.
- `RagDatabase` and `FtsStrategy` gain an optional `supportsAttributeFilters` flag. Custom
  implementations fail closed: a search that passes a filter throws
  `AttributeFiltersUnsupportedError` unless the implementation sets `supportsAttributeFilters: true`
  and applies the filter in every leg. Searches without a filter are unaffected.

- `insertChunks` / `replaceSource` rows on `RagDatabase` and `PostgresRagDatabase` take an optional
  `attributes` string (serialized JSON); it defaults to `"[]"` when omitted.
- `RankedCandidate` gains `attributes`, and `RagResult` carries `attributes` (see above).
- `RagIndexer.index` takes an optional fifth `options` parameter (`{ attributes }`).
- Custom `RagDatabase` implementations must persist `attributes` and return
  `attributes::text AS attributes` from every search leg. Otherwise attribute filters and the
  catalog see no data.

### Fixed

- `ragMigrate` locates the package's `sql/` directory when `sqlDir` is omitted (ESM and CJS, Node
  and Bun). 0.2.5 and earlier threw "Could not auto-detect SQL directory" unless `sqlDir`
  was passed. A missing directory now throws an error naming the path.
- Reranking returns at most `topK` results: reranked output is sorted by score and capped, and the
  fallback after a reranker error is the fused top-`topK` (it could return up to
  `max(topK, rerankCandidates)`).
- `RagIndexer.index()` with an empty chunk list deletes the source's existing chunks (it returned 0
  and left them searchable).
- A leg weight of `0` disables the leg: the adapter skips its query and none of its candidates are
  fused. Previously the leg still ran and its candidates could fill the tail of the results.
- `recommendForLanguage` reports `stemming` and `isCjk` for the exact language code, matching
  `rag_fts_config()`, the BM25 groups and the adapter's CJK routing (`pt-BR` → `"none"`,
  `zh-TW` → `isCjk: false`). `needsNormalization` still uses the base code.
- `OpenAiCompatibleEmbedder` sends the text unchanged when `queryPrefix` or `documentPrefix` is
  `""` (it sent `": text"`).
- `PostgresRagDatabase` validates `ivfflatProbes` (positive integer) in the constructor.
- `CachingStopWordsLoader` / `CachingSynonymLoader`: a load in flight during `invalidate()` no
  longer writes its stale result into the cache.
- The `stopWordsApplied` span attribute and log field are true only when a stop word was removed.
- Thai: `normalizeForLanguage` / `LanguageNormalizer` drop mai yamok (ๆ), with any whitespace
  before it, from the indexed `content_normalized` and the lexical query, so attached, spaced
  and omitted forms match in the keyword leg. Paiyannoi (ฯ) is no longer stripped from query
  words, so `กรุงเทพฯ` and `ฯลฯ` match documents as written. Re-index Thai sources to normalize
  their stored text.
- `Chunker.chunk()`: overlap is carried into a following paragraph that is split by sentences, and
  a buffer holding only carried overlap is no longer emitted as a duplicate chunk.

### Notes

- No backfill: rows indexed before upgrading hold `attributes = []`. They match `not {...}` and
  `exists: false` conditions but no positive condition until re-indexed with attributes.
- Case-insensitive string matching uses JS `toLowerCase()` and does not fold accents or `ß`.

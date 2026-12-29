# pg-hybrid-rag

Hybrid RAG search library using pgvector, pg_trgm (+ optional pg_bigm for CJK), and PostgreSQL full-text search with Postgres-native stemming and Reciprocal Rank Fusion.

## Build & Test

```bash
bun run build          # tsup → dual ESM/CJS in dist/
bun run typecheck      # tsc --noEmit
bun run lint           # biome check
bun run lint:fix       # biome check --write (auto-fix)
bun test               # bun:test, all tests in tests/ (integration suite skips unless PG_INTEGRATION=1)
bun test tests/pipeline.test.ts  # single file
bun run examples/playground.ts   # live integration test (needs DB + embedding API)
bun run docs:dev       # VitePress docs site (docs/), Divio layout: tutorials / how-to / reference / explanation
bun run docs:check     # type-check every ```ts sample in docs/ against src/ (`<!-- no-check -->` skips one)
bun run docs:build     # static site → docs/.vitepress/dist (deployed to GitHub Pages by .github/workflows/docs.yml)
```

No test database needed for the default run — tests use mocks for all DB and embedding calls. The playground example creates and drops an isolated database automatically.

### Index-utilization integration tests (`tests/integration/`)

Mock-based tests can't see query plans, so a separate EXPLAIN-based suite verifies every search/maintenance leg uses its intended index. Gated by `PG_INTEGRATION=1` (skips by default), needs the custom image (vchord + pg_textsearch + pg_bigm); no embedding API (random vectors).

```bash
cd examples && podman compose up -d db   # or: docker compose up -d db
PG_INTEGRATION=1 POSTGRES_USER=user POSTGRES_PASSWORD=password bun test tests/integration
```

`pgHarness.ts` captures the **real** SQL+params the adapter issues (no hand-copied SQL → can't drift), then EXPLAINs each with seq scans penalized AND the tenant btrees hidden, so a leg must use its own vector/GIN/BM25 index or fail. Covers: ivfflat/vchordrq vector, pg_trgm keyword, pg_bigm CJK keyword, tsvector FTS (both `plainto`/`to_tsquery` forms), BM25 partial-index routing, the migration-016 `idx_rag_source` delete path, and the 0.7.0 paths (`kaExport`, `kaRetention`, `kaVector`): export and retention must use their 023/024 btrees with no Sort node, and reference "all" scans only its capped chunks.

Gotchas: on the tiny test tables the planner picks a Sort even when an ordered index path exists, so no-Sort assertions pass `["enable_sort = off"]` to `explain()` and check `sortNodeTypes`. A new `rag_documents` index must be added to the hidden-index lists in the `indexUsage`, `attributeFilters` and `filterUnderReturn` tests, or those legs may silently pick it.

### Benchmark regression check (`examples/benchmark/regression.ts`)

After a change that could move retrieval quality, such as a DB image or extension upgrade, a migration, or an adapter/SQL/fusion change, re-run the Arabic + Thai benchmark suites and compare them against the committed `examples/benchmark/baselines.json`. This needs the DB, GPU infinity and thai-segmenter up, plus local corpus caches. Full setup is in `examples/benchmark/BASELINES.md`.

```bash
bun run examples/benchmark/regression.ts   # all suites, ~20 min on GPU; exit 1 on regression (POSTGRES_PORT must match the compose db port)
bun run examples/benchmark/regression.ts --list
```

A metric is flagged when |Δ| > max(0.005, 1/n), where 1/n is one query's worth. Results served from a CPU embedder aren't comparable to the GPU baselines. Result JSONs record `settings` (env knobs) and `server` (Postgres + extension versions).

### Playground setup

```bash
cp examples/.env.example examples/.env   # fill in EMBEDDING_API_KEY; playground builds DATABASE_URL from POSTGRES_* vars
cp examples/.env .env                    # playground reads .env from project root (bun CWD)
cd examples && docker compose up -d      # or: podman compose up -d
bun run examples/playground.ts           # basic run
bun run examples/playground.ts --vectorchord --bm25 --cjk   # all optional extensions
```

## Architecture

Three-way hybrid search fused via RRF:
1. **Vector** — cosine similarity via pgvector (`embedding <=> vector`)
2. **Keyword** — pg_trgm `word_similarity` on `content` (or pg_bigm query-bigram coverage for CJK)
3. **FTS** — tsvector/tsquery with language-specific Postgres stemming + synonym expansion

### Core flow

**Search** (`RagPipeline.search`): strip punctuation → normalize query → remove stop words → embed → run 3 parallel DB queries (with optional `languages` filter) → RRF fusion → optional relevance cutoff → optional cross-encoder reranking

**Index** (`RagIndexer.index`): embed chunks (asserting the embedder returned one vector per chunk) → delete old chunks for source → insert into `rag_documents`, stamping each row with its `chunk.metadata.language` (falling back to the `index()` `language` arg) so the tsvector trigger stems per-row

**Chunk** (`Chunker.chunk`): split by paragraphs → sentences → hard fixed-size fallback (slices a delimiter-free/oversized sentence on code-point boundaries so nothing is emitted uncapped), with 75-char word-boundary overlap. Optionally prefixes chunks via a pluggable `prefixFn` callback. Supports token-limit mode (`new Chunker({ tokenLimit: 512 })`) with language-aware char-per-token heuristics for denser chunks.

### Key files

| File | Role |
|------|------|
| `src/RagPipeline.ts` | Search orchestrator |
| `src/RagIndexer.ts` | Indexing orchestrator |
| `src/Chunker.ts` | Semantic recursive chunker |
| `src/punctuation.ts` | Trailing punctuation stripping (Latin/Hindi/Arabic/CJK) |
| `src/language.ts` | Unicode script-based language detection |
| `src/languageFallback.ts` | Pure helpers for `fallbackLanguages`: option validation, step order + code expansion (`codeGroups`: codes in one step always share stemming/CJK routing), threshold checks. The chain itself is `RagPipeline.searchWithFallback` over `searchLanguage` |
| `src/deadline.ts` | `withDeadline` (abortable timeout for filter model, detector, translator) and `assertTimeoutMs` |
| `src/adapters/EldLanguageDetector.ts`, `OpenAiCompatibleTranslator.ts` | Optional `LanguageDetector` (caller passes its own `eld` instance) and `QueryTranslator` |
| `src/recommend.ts` | Per-language setup recommender (`recommendForLanguage`) — embedder/dimensions/vectorMinScore/keywordMinScore + stemming/normalization/CJK flags |
| `src/synonymExpander.ts` | Synonym expansion + tsquery builder |
| `src/rrf.ts` | Reciprocal Rank Fusion |
| `src/stopWords.ts` | Stop word removal |
| `src/types.ts` | All type definitions |
| `src/interfaces.ts` | Provider interfaces (SqlClient, EmbeddingProvider, RagDatabase, ChunkingProvider, etc.) |
| `src/migrate.ts` | SQL migration runner |
| `src/adapters/PostgresRagDatabase.ts` | Postgres adapter — 3-way search SQL, insert, delete, optional CJK |
| `src/adapters/OpenAiCompatibleEmbedder.ts` | Fetch-based OpenAI-compatible embedding client with batched requests (`batchSize`, `concurrency`) and per-request timeout + retry-with-backoff (`timeoutMs`, `maxRetries`, `retryBaseDelayMs`) |
| `src/adapters/CachingStopWordsLoader.ts` | 30s TTL per-tenant stop words cache |
| `src/adapters/CachingSynonymLoader.ts` | 30s TTL per-tenant synonym cache |
| `src/adapters/fts/TsvectorFts.ts` | Default FTS strategy (tsvector/tsquery) |
| `src/adapters/fts/Bm25Fts.ts` | BM25 FTS strategy (pg_textsearch); matches `content_normalized`, drops zero-score non-matches |
| `src/adapters/fts/bm25LanguageGroups.ts` | BM25 language groups + partial-index predicate |
| `src/adapters/sqlHelpers.ts` | Shared filter-clause + row-mapping helpers |
| `sql/010_vectorchord.sql` | Optional vchordrq index (gated by `vectorchord`) |
| `sql/011_pg_textsearch.sql` | Optional BM25 indexes (gated by `bm25`) |
| `sql/012_drop_dead_index.sql` | Drops the unused `content_stemmed` index + column (dead since migration 008) |
| `sql/015_bm25_normalized_textsearch.sql` | Rebuilds the BM25 indexes on `content_normalized` (gated by `bm25`) |
| `sql/016_source_index.sql` | Composite `(tenant_id, source_type, source_id)` index for the delete/replace path |
| `src/metadata/attributes.ts` | Attribute normalization/validation (types, formats, E.164/date/decimal checks, JS case folding) and the stored-entry encoding |
| `src/metadata/filterSchema.ts` | Filter grammar: `FILTER_JSON_SCHEMA` / `FILTER_GENERATION_SCHEMA`, `validateFilter`, limits, catalog-aware checks |
| `src/metadata/compileFilter.ts` | Compiles a validated filter to parameterized SQL (GIN-friendly `@>` containment where possible) |
| `src/metadata/briefing.ts` | Renders the tenant catalog into a bounded prompt briefing for the filter model |
| `src/adapters/CachingMetadataCatalog.ts` | Per-tenant catalog (observed + registered keys), TTL cache, `register`/`unregister`/`describe` |
| `src/adapters/CohereCompatibleReranker.ts`, `TeiReranker.ts`, `LlamaCppReranker.ts` | Fetch-based `RerankerProvider`s (shared request logic in `rerankHttp.ts`); TEI sends parallel batches of `batchSize` (default 8, as servers often cap requests at 8); llama.cpp returns raw logits for bge-style models, so `LlamaCppReranker` applies the sigmoid (`normalizeScores: false` for Qwen3, which the server already normalizes); it splits candidates between servers when `baseUrl` is an array |
| `src/adapters/httpClient.ts` | Shared by all HTTP adapters: timeout, retry, capped response bodies, errors without key/URL/`cause` |
| `src/adapters/tableName.ts` | `rag_documents` defaults, `StoreTable`, `assertIdentifier` (required before any table/index name is inlined) |
| `src/config/registry.ts`, `definitions.ts`, `parseOptions.ts` | Provider registry, built-in definitions (reject `apiKey`/`baseUrl` in options), option parsing |
| `src/config/validateConfig.ts`, `PipelineConfigStore.ts` | Config validation (errors name the JSON path; includes `index.attributeLimits`, `search.filterLimits`), versioned storage and activation |
| `src/config/providerRef.ts` | Provider ref rules shared by configs and stores |
| `src/promiseCache.ts` | Cache that shares pending loads (up to 10 s) and keeps results for a TTL; used by the pipeline factory and the stop-word and synonym loaders |
| `src/config/PipelineFactory.ts`, `buildProviders.ts` | Builds indexer + pipeline from a stored config, with caching |
| `src/stores/StoreManager.ts`, `storeDdl.ts`, `storeRows.ts` | Per-embedding-model tables: `create`/`finalize`/`adopt`/`update`; DDL generated in TS |
| `src/stores/syncStores.ts` | `ragMigrate` step that applies newly enabled features to every store table (best effort after a failed migration too) |
| `src/adapters/OpenAiCompatibleFilterModel.ts` | Fetch-based `FilterModelProvider` using strict `json_schema` output, with timeout + retry |
| `sql/017-019_*.sql` | `attributes` JSONB column + GIN index, `rag_metadata_registry`, registry RLS (019, only with `rls`) |
| `sql/020_stop_words_unique.sql` | Dedupes `rag_stop_words`, unique index on `(tenant_id, language, word)` |
| `sql/021_force_rls.sql` | `FORCE ROW LEVEL SECURITY` on the tenant tables (only with `rls`); header documents how a future backfill lifts it |
| `sql/022_rls_empty_tenant.sql` | Recreates the tenant policies with `NULLIF(current_setting(...), '')` so an emptied GUC matches no rows instead of failing `::uuid` (only with `rls`) |
| `sql/023_created_at_index.sql` | `(tenant_id, source_type, created_at, id)` btree for export with `sourceTypes` (one ordered LIMIT scan per type, UNION ALL) and `deleteOlderThan` (no ORDER BY); plain `CREATE INDEX` (header documents building it CONCURRENTLY first on large tables) |
| `sql/024_tenant_created_index.sql` | `(tenant_id, created_at, id)` btree for export with no `sourceTypes`; same CONCURRENTLY note |
| `src/vectorQueries.ts` | `searchByVector` / `similarTo` over `RagDatabase.vectorSearch` (cosine score, `vectorMinScore` default 0, reference modes all/mean/first; "all" scans at most `MAX_REFERENCE_CHUNKS` = 20 chunks in chunk-index order, module-internal in `vectorRefSql.ts`) |
| `src/nearDuplicates.ts` | `findNearDuplicates`: one best chunk per source at or above a threshold |
| `src/rerankGap.ts` | `rerankVectorGap`: validation and the split into candidates close to the best vector score (reranked) and the rest (appended in fused order) |
| `src/rerankPutBack.ts` | `restoreLegStats`: copies `legScores`/`legRanks` back onto reranked results by `(sourceType, sourceId, chunkIndex)` |
| `src/legStats.ts` | Per-leg score/rank collection used by RRF and linear fusion (`RagResult.legScores`/`legRanks`) |
| `src/RagExporter.ts`, `src/exportCursor.ts` | Keyset-paginated embedding export; cursor tied to its window (`InvalidCursorError` otherwise) |
| `src/adapters/pgContext.ts` | `PgContext`: shared transaction/GUC helpers for the `pg*` modules |
| `src/adapters/vectorSql.ts`, `vectorOnlySql.ts`, `vectorRefSql.ts` | Pure SQL builders: hybrid vector leg, vector-only search, reference-based search |
| `src/adapters/pgVectorSearch.ts`, `pgExport.ts`, `pgRetention.ts` | `PostgresRagDatabase` delegations for `vectorSearch`, `exportVectors`, `deleteOlderThan` (SQL in `exportSql.ts`, `retentionSql.ts`) |
| `sql/025_pipeline_configs.sql` | `rag_stores` (shared by all tenants) and `rag_pipeline_configs` (one active version per tenant + name) |
| `sql/026_pipeline_configs_rls.sql` | RLS + FORCE on `rag_pipeline_configs`; `rag_stores` readable by all, writable only by its owner (only with `rls`) |
| `sql/027_trigger_language_cast.sql` | Trigger function passes `language::text` to `rag_fts_config()`; no backfill |
| `sql/001-027_*.sql` | Database migrations (extensions, tables, indexes, triggers, RLS, stemming, CJK, normalization) |

## Design patterns

- **Dependency injection** — all providers passed at construction. Library owns no I/O; consumers provide SqlClient, TransactionProvider, EmbeddingProvider, optional RerankerProvider.
- **Multi-tenant** — every table holding tenant data has `tenant_id` (`rag_stores` holds none). Optional RLS via migrations 007 + 019, FORCEd by 021 so the table owner is bound too (superuser/BYPASSRLS exempt); 022 maps an empty `app.current_tenant_id` to NULL (no rows, no cast error).
- **Interface-first** — core logic depends on interfaces in `interfaces.ts`, not concrete adapters.
- **No env vars** — all config is explicit constructor params.
- **No runtime dependencies** — zero npm dependencies. Stemming handled by Postgres via `rag_fts_config()` SQL function.
- **Postgres-native stemming** — tsvector trigger uses language-specific Postgres FTS configs (english, spanish, french, etc.). Languages without a native config fall back to `'simple'`.
- **Per-language setup recommender** — `recommendForLanguage(lang)` (`src/recommend.ts`) is a pure, advisory lookup returning calibrated starting points (`bge-m3`/1024-dim/`maxTokens` 8192/`vectorMinScore` 0.4 — measured for ar/th, multilingual default elsewhere; `maxTokens` is a truncation ceiling, NOT a recommended chunk size — chunk well under it; `keywordMinScore` 0.6 for Thai, else the 0.35 default, which raising would hurt for Arabic) plus structural flags derived from existing sources of truth: `stemming` mirrors `rag_fts_config` (sync-guarded by a test against `sql/014`, and includes Arabic which `BM25_LANGUAGE_GROUPS` omits), `isCjk` from `CJK_LANGUAGES` (the same list `PostgresRagDatabase` routes to pg_bigm), `needsNormalization` from `normalizeForLanguage`. `stemming` and `isCjk` match the exact code like the DB and adapter do (`pt-BR` → `none`, `zh-TW` → not CJK); only `needsNormalization` and `keywordMinScore` use the base code. No segmenter is recommended (Thai A/B was a clean negative). Embedding `dimensions` is a per-table choice (one `vector(N)` column shared by all tenants), so mixed-dimension models need separate stores (`StoreManager`) or databases. Constants stay module-internal (tests import them via relative path), matching the `bm25LanguageGroups` precedent.
- **Optional CJK support** — pg_bigm for keyword search on Chinese/Japanese/Korean. Enabled via `{ cjk: true }` in migration and adapter constructor.
- **Optional language scoping** — `languages` filter restricts all 3 search legs to specific document languages via `WHERE language = ANY(...)`. Omit for cross-language search (default). Uses `string_to_array($N::text, ',')` for driver-agnostic array parameter binding; because values are joined on `,` and re-split in SQL, `buildFilters` rejects any filter value containing a comma with a clear error rather than silently corrupting the filter.
- **Ordered language fallback** — `fallbackLanguages` + `minMatch` run one full `hybridSearch` per language (query language, then each fallback), each with its own stemming/normalization/`languages` filter, and return only the first language's results that reach the threshold (no top-up). The reranker score decides when its threshold is set and the rerank succeeded; otherwise raw `legScores.vector` OR `legScores.keyword`, checked before the `topK` cut. `fallbackMinMatch` overrides per field for cross-language steps, because correct cross-language matches score far lower (bge-reranker-v2-m3 median .48 vs .98). A translated query replaces the original for the whole step (embedding, lexical, reranker). Detector/translator failures log and degrade, never throw; contradictory options throw before any I/O (including `vectorMinScore` above `minMatch.vector`).
- **Zero-weight legs are skipped** — a `vectorWeight`/`keywordWeight`/`ftsWeight` of exactly `0` puts the leg in `HybridSearchParams.skipLegs`; `PostgresRagDatabase` returns `[]` for it without a connection, and the pipeline also drops any rows a custom adapter returns for it (the query is still embedded).
- **Parallel search** — PostgresRagDatabase runs all 3 search legs concurrently via separate connections (`Promise.allSettled`, then throws an `AggregateError` naming every failed leg: one leg's failure fails the whole search rather than returning partial results).
- **Index-driving keyword search + per-query planner GUCs** — the keyword leg matches via index-friendly operators so the GIN indexes apply (a bare `word_similarity(a, b) > threshold` comparison can't be turned into an index condition). pg_trgm: `$2 <% content` drives `gin_trgm_ops`, scored by `word_similarity`, with `keywordMinScore` applied via the `pg_trgm.word_similarity_threshold` GUC. CJK pg_bigm: `content =% $2` is a pure `gin_bigm_ops` candidate probe (gated by a low internal `pg_bigm.similarity_limit` floor), then relevance is query-bigram **coverage** (`shared ÷ query bigrams`, via `show_bigm`) filtered and ranked against `keywordMinScore` — length-independent, unlike symmetric `bigm_similarity`. These threshold GUCs and the vector leg's IVFFlat `ivfflat.probes` (constructor `ivfflatProbes`, default 10 — Postgres defaults to 1, which hurts recall) are applied transaction-locally via `set_config(name, $value, true)` inside a `BEGIN`/`COMMIT` (the GUC name is a trusted constant; only the value is bound). This requires `withConnection` to pin all queries to one connection.
- **Batched embedding** — OpenAiCompatibleEmbedder splits texts into configurable batches (`batchSize`, default 32) with configurable concurrency (default 1, sequential).
- **Resilient embedding** — OpenAiCompatibleEmbedder aborts each request after `timeoutMs` (default 30s, `0` disables) via AbortController, and retries transient failures (HTTP 429/5xx, network errors, timeouts) up to `maxRetries` times (default 2) with exponential backoff (`retryBaseDelayMs`, default 250ms). Non-retryable 4xx responses fail fast. A 200 response whose body doesn't match `{ data: Array<{ embedding }> }` (wrong shape, missing `data`, or an embedding count mismatching the request) throws a non-retryable error instead of retrying on an opaque `TypeError`.
- **Token-limit chunking** — Chunker accepts `{ tokenLimit }` and computes per-language char limits using heuristic chars-per-token ratios (0.8 safety margin). Produces denser chunks for Latin scripts (~3x vs flat char limit).
- **Pluggable chunk prefix** — `prefixFn?: (metadata: Record<string, string>) => string | undefined` in `ChunkerConfig`. Called once per chunk batch; return a label (e.g. `[Name | Brand]`) or `undefined` to skip. Replaces the old hardcoded name/brand extraction.
- **Pluggable chunker** — `RagIndexer.index()` takes a `Chunk[]` from any source, so any chunker works (sync or async, e.g. Chonkie's async `RecursiveChunker`, see `docs/tutorials/plug-in-a-chunking-library.md`). `ChunkingProvider` is optional: the sync `chunk()` + optional `chunkSegmented()` contract `Chunker` implements; nothing in the library calls it.
- **Batch inserts** — PostgresRagDatabase inserts up to 6553 chunks per INSERT statement (10 bind params per row, Postgres' 65535-parameter limit); more are split into several statements in one transaction.
- **Punctuation handling** — trailing punctuation stripped before matching (Latin, Hindi, Arabic, CJK).
- **Pluggable FTS strategy** — the FTS leg is an injectable `FtsStrategy` on `PostgresRagDatabase` (`fts` option). `TsvectorFts` (default) uses tsvector/tsquery + `rag_fts_config()`; `Bm25Fts` uses pg_textsearch BM25 (`content_normalized <@> query`, dropping zero-score non-matches so only genuine lexical hits feed RRF — pg_textsearch otherwise pads top-K up to LIMIT, and RRF fuses by rank). The pipeline passes `synonymLookup` (not a pre-built tsquery); the strategy builds its own query form (`buildFtsQuery` vs `buildBm25Query`).
- **BM25 per-language partial indexes** — `Bm25Fts` scopes the FTS leg to `params.language`'s group via `bm25LanguagePredicate()` so the planner uses the matching partial `bm25` index. The bm25 indexes match `content_normalized` (migration 015 rebuilds migration 011's raw-`content` indexes on the normalized column, so a normalized query — e.g. Arabic orthographic folds — aligns with indexed content like the pg_trgm/tsvector legs). `BM25_LANGUAGE_GROUPS` (TS) and the `sql/011` + `sql/015` literals are kept in sync by a test.
- **Typed attribute filters** — articles carry typed, namespaced attributes (`index(..., { attributes })`, stored as a JSONB entry array in `rag_documents.attributes`, returned as `RagResult.attributes`). `search({ filter })` takes an `and`/`or`/`not` tree of `{ ns, key, op, value, type, caseSensitive }` conditions, validated (`validateFilter`) before any embedding/SQL work and compiled to parameterized SQL applied in all three legs. Matching is type-strict; case folding is JS `toLowerCase()` (no accent/ß folding). Legacy rows hold `[]` (no backfill): they match `not` and `exists: false` only. **Fails closed**: a `RagDatabase`/`FtsStrategy` must set `supportsAttributeFilters: true` or a filtered search throws `AttributeFiltersUnsupportedError`. Optional `autoFilter` uses a pluggable `FilterModelProvider` + `MetadataCatalogProvider`; generated filters are validated (`rejectUnknownKeys`, `enforceAllowedValues`), dropped with a warn when invalid, ANDed with the explicit filter, and re-run without the generated filter when all legs are empty (`autoFilterRetryOnEmpty`, default true; `SearchDiagnostics.generatedFilterStatus` stays `applied` after a retry). `ivfflatIterativeScan` accepts only `off`/`relaxed_order`.
- **Gated optional extensions** — `ragMigrate` flags `vectorchord` (migration 010, `vchordrq` index swap) and `bm25` (migration 011, pg_textsearch). Both require `shared_preload_libraries` + restart (ops prerequisite, not in the migration).

## Schema

- `rag_documents` — chunks with `vector(N)` embeddings (`ragMigrate` `embeddingDimensions`, default 384, fresh installs only), auto-populated tsvector (language-aware), metadata JSON, per-tenant
- `rag_documents.attributes` — JSONB array of typed, namespaced attribute entries (migration 017, GIN-indexed); `[]` for legacy rows
- `rag_metadata_registry` — per-tenant registered metadata keys (migration 018; RLS in 019)
- `rag_stop_words` — per-tenant, per-language stop words
- `rag_synonyms` — per-tenant synonyms with `direction` (two_way/one_way)
- `rag_documents_<name>` — store tables, one per embedding model: `rag_documents` layout, index prefix `rs_<name>_`; vector index built by `finalize()`
- `rag_stores` — store registry (dimensions, data providers, `loading`/`ready`), shared by all tenants (migration 025); with RLS writable only by its owner (026)
- `rag_pipeline_configs` — per-tenant versioned pipeline configs (migration 025; RLS in 026)
- `_rag_migrations` — migration tracking
- `rag_fts_config()` — SQL function mapping language codes to Postgres regconfig

## Conventions

- Runtime: Bun (tests use `bun:test`, build uses tsup targeting ES2022)
- Linter: Biome (`bun run lint`)
- Strict TypeScript, no `any`
- All SQL uses parameterized queries — never interpolate user input
- Migration SQL splitter is dollar-quote-aware (bare `$$` and named tags like `$func$`/`$do$`; opens on the first tag, closes only on the matching tag) — semicolons inside PL/pgSQL function bodies are preserved
- `CachingSynonymLoader` handles JSONB synonyms as both parsed arrays and raw JSON strings (driver-dependent); a malformed or non-array row is skipped per-row rather than failing the whole tenant load
- Exports barrel: `src/index.ts` — all public API re-exported from here
- Tests mock `RagDatabase`, `EmbeddingProvider`, and `RerankerProvider` interfaces — no real DB in tests
- Language detection via Unicode character ranges, not external libraries

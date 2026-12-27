# Production checklist

Use this list before you put pg-hybrid-rag in front of users. Each item links to the guide that covers it.

## Database

- **Extensions.** pgvector 0.8.7 or later (0.8.6 and earlier have an IVFFlat build overflow, [pgvector#1036](https://github.com/pgvector/pgvector/issues/1036)) and pg_trgm are installed. Optional extensions you use (VectorChord, pg_textsearch, pg_bigm) are installed, and those that need it are in `shared_preload_libraries`. See [Prepare PostgreSQL](/how-to/prepare-postgres).
- **Migrations.** `ragMigrate` runs at deploy time with a `TransactionProvider`, so each migration file applies atomically. The `rls`, `cjk`, `vectorchord` and `bm25` flags match the features you use. See [Run migrations](/how-to/run-migrations).
- **Embedding dimension.** `embeddingDimensions` on the first migration matches your embedding model. It only applies to a fresh install. To move to a model with another dimension later, add a [store](/how-to/multiple-embedding-models), or [change the column](/how-to/configure-embeddings#change-the-embedding-dimension); both need every document embedded again.
- **Vector index.** The IVFFlat index was rebuilt after the initial data load, and `ivfflatProbes` was chosen for your `lists`. See [Tune the vector index](/how-to/tune-vector-index).
- **Backups** are out of scope for the library. Cover the RAG tables with your normal Postgres backup and restore process.

## Connections and tenancy

- **Connection pinning.** `withConnection` runs every query in its callback on one connection. If your provider already wraps the callback in a transaction, the adapter uses `manageTransaction: false`. See [Connect your database driver](/how-to/connect-database-driver).
- **Row-level security.** With `rls: true`, each transaction sets `app.current_tenant_id`. The application connects as a role that is not a superuser and lacks `BYPASSRLS`, since those roles bypass the policies; a separate non-owner role is preferred. Migration 021 forces the policies on the table owner too, so any process that connects as the owner (scripts, seeding, backfills) must also set the tenant or it sees no rows. See [Use multi-tenancy and row-level security](/how-to/multi-tenancy-rls).
- **ID formats.** Tenant IDs and source IDs are UUIDs; the columns are typed `uuid`.

## Relevance

- **Query language.** Every search passes `language` (or a single-entry `languages`). See [Search across languages](/how-to/multilingual-search).
- **`vectorMinScore`.** Calibrated for your embedding model. The `0.8` default suits e5-family models and can silently drop the vector leg for others. See [Tune relevance](/how-to/tune-relevance#calibrate-vectorminscore-for-your-embedder).
- **`keywordMinScore`.** Set for your language; Thai needs a higher value than the default. If a tenant has tens of thousands of chunks, measure the keyword leg's latency too, because it grows with the tenant. See [Tune relevance](/how-to/tune-relevance#set-keywordminscore-for-your-language).
- **Evaluation set.** A labeled query set exists, and you have a baseline to compare against after changes. See [Tune relevance](/how-to/tune-relevance#measure-recall-k-and-mrr).
- **Reranking.** If you rerank, you tested it with as many candidates as you use in production, and saw no "Reranker failed" warning. A request over the server's limits fails, and the search quietly returns the fused results. See [Match TEI's batch limit](/how-to/rerank#match-tei-s-batch-limit) and [Use a llama.cpp server](/how-to/rerank#use-a-llama-cpp-server).
- **Language fallback.** If you use `fallbackLanguages`, `minMatch` and `fallbackMinMatch` were calibrated on your own content, including questions it can't answer. See [Set the thresholds](/how-to/multilingual-search#set-the-thresholds).
- **Full questions.** If users ask full questions, you know that the default full-text leg rarely matches them, and you have compared it with BM25. See [When to use BM25](/how-to/bm25#when-to-use-it).

## Metadata

- **Attribute limits.** The defaults (50 attributes, 20 values per attribute, 256 characters per string) fit your documents, or `attributeLimits` is set on the indexer. See [Filter search results by metadata](/how-to/filter-by-metadata).
- **User-supplied filters** are validated with `validateFilter` before the search, and errors go back to the caller.
- **Legacy rows** indexed before attributes existed were re-indexed if they must be filterable.
- **Auto-filter.** `filterTimeoutMs` and the filter model's `timeoutMs` and retries fit together, and you watch `generatedFilterStatus`. See [Generate filters from the query](/how-to/auto-filter#fit-the-timeouts-together).

## Saved pipelines and stores

Skip this section if you build pipelines in code.

- **One registry.** Every process that saves or loads configs, or manages stores, imports the same registry module. See [Save pipeline configs](/how-to/saved-pipelines#_1-share-one-registry).
- **Connections.** URLs and API keys stay in code or a secret store. A lookup function accepts only known names.
- **Roles.** A setup role creates and finalizes stores; the application role can't create tables. See [Use several embedding models](/how-to/multiple-embedding-models#why-the-application-role-shouldn-t-create-tables).
- **Writes.** Indexing and deleting use `load(..., { fresh: true })`, so they never go to the previous store after an activation.
- **Rollback.** You have activated an earlier version once, as a test. It takes up to 30 seconds (`cacheTtlMs`) to reach other processes.

## Timeouts and failures

- **Embedder.** `OpenAiCompatibleEmbedder` defaults to a 30-second timeout and 2 retries. Lower the timeout for the search path if needed. See [Configure embeddings](/how-to/configure-embeddings).
- **Filter model.** 10-second request timeout and 1 retry by default, bounded by the pipeline's 3-second `filterTimeoutMs`.
- **Language detector.** Bounded by `languageDetectionTimeoutMs` (500 ms by default). It runs before the first search, so a slow detector delays every `language: "auto"` query.
- **Query translator.** Bounded by `queryTranslationTimeoutMs` (1.5 seconds by default) per fallback language, one after another, so a search that reaches a second fallback can wait 3 seconds for translations. Set it from your model's measured latency: translations that miss the deadline are skipped, with only a logged warning. See [Translate the query](/how-to/multilingual-search#translate-the-query).
- **Reranker.** The included rerankers time out after 5 seconds per request by default (`timeoutMs`), and the search falls back to the fused results. Choose a limit your users can wait for.
- **Your own providers.** The pipeline sets no timeout on a reranker or segmenter you write; set one in each.
- **Search legs fail fast.** Any leg's error fails the whole search. Your caller decides whether to retry or show an error.

## Data sent to other services

- **Query text leaves your system** when the embedder, reranker, filter model, language detector or query translator is a hosted service. The embedder and reranker also receive document text. Check that each provider's retention terms and region fit your data policy.

## Observability

- A `logger` is set on the pipeline and the indexer, a `tracer` on the pipeline, and you alert on reranker, filter-model, language-detection and translation warnings. See [Monitor searches](/how-to/observability).

## Reindexing

- **Content changes.** `index()` replaces a source's chunks atomically; call it whenever a document changes, and `deleteSource()` when it is removed. See [Index documents](/how-to/index-documents).
- **Changes that need a full re-index:** a different embedding model or dimension, a new or changed `Normalizer` or `Segmenter`, or different chunker settings.
- **New stemmer mappings** need a tsvector rebuild, not a re-embed. See [Search across languages](/how-to/multilingual-search#add-a-stemmer-for-a-new-language).
- **Caches.** Stop words and synonyms are cached for 30 seconds per tenant, and the metadata catalog for 5 minutes. Call `invalidate(tenantId)` after bulk changes if they must show up sooner. See [Manage stop words and synonyms](/how-to/stop-words-and-synonyms).

## Related

- [Troubleshoot searches](/how-to/troubleshooting)
- [How-to guides](/how-to/)
- [Tenancy and security](/explanation/tenancy-and-security)
- [Indexes and performance](/explanation/indexes-and-performance)

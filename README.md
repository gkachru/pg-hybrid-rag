# pg-hybrid-rag

Hybrid RAG search for PostgreSQL. Each query runs vector similarity (pgvector), trigram matching (pg_trgm) and full-text search in parallel, then fuses the three ranked lists with Reciprocal Rank Fusion (RRF). Stemming is Postgres-native and multilingual, stop words and synonyms are per tenant, and CJK keyword search is available through pg_bigm. Zero npm dependencies.

**Documentation: https://gkachru.github.io/pg-hybrid-rag/** — tutorials, how-to guides, the full API reference and explanations. The source is in [`docs/`](docs/).

## Why pg-hybrid-rag?

Vector search alone handles semantic queries ("comfortable running shoes") but misses exact matches ("Nike Air Max 270"), product codes and keyword-heavy queries. Running three strategies and fusing them with RRF covers both, without tuning each one separately.

Everything runs inside Postgres: no Elasticsearch, Redis or external search engine. If you already run Postgres with pgvector, you can add hybrid search without new infrastructure. All I/O is injected through small interfaces, so the library works with any database driver, embedding provider and framework.

## Installation

```bash
npm install pg-hybrid-rag
# or
pnpm add pg-hybrid-rag
# or
bun add pg-hybrid-rag
```

In a monorepo you can reference the package locally: `"pg-hybrid-rag": "workspace:*"` with pnpm or bun workspaces, or `"pg-hybrid-rag": "file:../rag"` without them.

**Prerequisites:**
- Node.js 18+ or Bun 1.0+
- PostgreSQL with the `pgvector` and `pg_trgm` extensions ([prepare PostgreSQL](https://gkachru.github.io/pg-hybrid-rag/how-to/prepare-postgres))
- Optional: `pg_bigm` for CJK keyword search, VectorChord for the `vchordrq` index, pg_textsearch for BM25
- For non-Bun runtimes, add `@types/node` as a dev dependency for type checking

## Quick start

```typescript
import {
  RagPipeline,
  RagIndexer,
  Chunker,
  PostgresRagDatabase,
  OpenAiCompatibleEmbedder,
  ragMigrate,
} from "pg-hybrid-rag";

// 1. Apply migrations
await ragMigrate(sqlClient);
// With CJK support: await ragMigrate(sqlClient, { cjk: true });

// 2. Set up adapters
const embedder = new OpenAiCompatibleEmbedder({
  baseUrl: "https://api.example.com",
  apiKey: "sk-...",
  model: "multilingual-e5-small",
});

const db = new PostgresRagDatabase(txProvider);
// With CJK: new PostgresRagDatabase(txProvider, { cjk: true });

// 3. Search (tenant_id and source_id are UUID columns)
const tenantId = "00000000-0000-0000-0000-000000000001";
const pipeline = new RagPipeline({
  tenantId,
  db,
  embedder,
});
const results = await pipeline.search("blue cotton shirt", { language: "en" });

// 4. Index
const indexer = new RagIndexer({ tenantId, db, embedder });
const chunker = new Chunker({
  tokenLimit: 512,
  overlap: 75,
  prefixFn: (m) => m.brand ? `[${m.name} | ${m.brand}]` : m.name ? `[${m.name}]` : undefined,
});
const chunks = chunker.chunk(text, { name: "Product Name", language: "en" });
await indexer.index("product", productId, chunks, "en"); // productId: a UUID string
```

`sqlClient` and `txProvider` wrap your database driver. `withConnection` must run every query of one call on a single pinned connection; see [Connect your database driver](https://gkachru.github.io/pg-hybrid-rag/how-to/connect-database-driver) for node-postgres, Prisma and postgres.js. The [getting-started tutorial](https://gkachru.github.io/pg-hybrid-rag/tutorials/getting-started) walks through a complete runnable setup.

## Features

| Area | What it does | Docs |
|---|---|---|
| Hybrid search | Vector, trigram and full-text legs, fused with RRF or linear fusion; per-leg weights and score floors | [RagPipeline](https://gkachru.github.io/pg-hybrid-rag/reference/rag-pipeline), [Tune relevance](https://gkachru.github.io/pg-hybrid-rag/how-to/tune-relevance) |
| Reranking | Optional cross-encoder reranking, with clients for Cohere-style services, Hugging Face TEI and llama.cpp or your own `RerankerProvider`, and relative and absolute score cutoffs | [Rerank results](https://gkachru.github.io/pg-hybrid-rag/how-to/rerank) |
| Chunking and indexing | Paragraph/sentence chunker with a token-limit mode; upsert-style indexing; a `ChunkingProvider` interface for other chunkers | [Index documents](https://gkachru.github.io/pg-hybrid-rag/how-to/index-documents), [Chunker](https://gkachru.github.io/pg-hybrid-rag/reference/chunker) |
| Metadata filters | Typed, namespaced attributes and an `and`/`or`/`not` filter grammar applied in every leg; fails closed on adapters that can't apply it | [Filter by metadata](https://gkachru.github.io/pg-hybrid-rag/how-to/filter-by-metadata) |
| Auto-filter | Optional filter model that derives a filter from the query, validated against the tenant's metadata catalog | [Generate filters from the query](https://gkachru.github.io/pg-hybrid-rag/how-to/auto-filter) |
| Language fallback | Searches the query's language first, then an ordered list of fallback languages, with pluggable language detection and query translation | [Fall back to other languages](https://gkachru.github.io/pg-hybrid-rag/how-to/multilingual-search#fall-back-to-other-languages) |
| Vector queries | `searchByVector`, `similarTo` and `findNearDuplicates` over stored embeddings | [RagPipeline](https://gkachru.github.io/pg-hybrid-rag/reference/rag-pipeline) |
| Export and retention | Keyset-paginated embedding export (`RagExporter`) and batched deletion of old rows (`deleteOlderThan`) | [Export vectors](https://gkachru.github.io/pg-hybrid-rag/how-to/export-vectors), [Retention](https://gkachru.github.io/pg-hybrid-rag/how-to/retention) |
| Multi-tenancy | `tenant_id` on every table that holds tenant data, with optional forced row-level security | [Isolate tenants with RLS](https://gkachru.github.io/pg-hybrid-rag/how-to/multi-tenancy-rls) |
| Optional extensions | VectorChord (`vchordrq`), pg_textsearch BM25 and pg_bigm, each gated by a `ragMigrate` flag | [BM25](https://gkachru.github.io/pg-hybrid-rag/how-to/bm25), [Vector index](https://gkachru.github.io/pg-hybrid-rag/how-to/tune-vector-index), [CJK and Thai](https://gkachru.github.io/pg-hybrid-rag/how-to/cjk-and-segmentation) |
| Stored pipelines | Optional versioned index and search configs saved in Postgres, and one table per embedding model | [Saved pipelines](https://gkachru.github.io/pg-hybrid-rag/how-to/saved-pipelines), [Multiple embedding models](https://gkachru.github.io/pg-hybrid-rag/how-to/multiple-embedding-models) |
| Migrations | `ragMigrate` applies the bundled SQL migrations, atomically per file when given a `TransactionProvider` | [Migrations](https://gkachru.github.io/pg-hybrid-rag/reference/migrations) |

## Language support

The `language` option is required on every search. Postgres stems English, Spanish, French, German, Italian, Portuguese, Romanian and Arabic natively. Other languages, including Hindi, Malay, Sinhalese and Thai, use the `simple` configuration, and the vector and trigram legs carry recall for them. Chinese, Japanese and Korean use pg_bigm for keyword search when `cjk: true` is set.

Language codes match exactly: an unlisted regional code such as `pt-BR` falls back to `simple`. `recommendForLanguage(code)` returns calibrated starting points (embedder, dimensions, `vectorMinScore`, `keywordMinScore`, normalization and CJK flags) for a language.

See the [language support reference](https://gkachru.github.io/pg-hybrid-rag/reference/languages) for the full code table, and [Search multilingual content](https://gkachru.github.io/pg-hybrid-rag/how-to/multilingual-search) for setup.

## Benchmarks

The repository includes retrieval benchmarks for an Arabic-dialect FAQ corpus and a Thai FAQ corpus. Their logs record the measurements behind the defaults and recommendations in the docs:

- [`examples/benchmark/BENCHMARKING_LOG.md`](examples/benchmark/BENCHMARKING_LOG.md): Arabic. Covers reranking a bounded union (`rerankCandidates`), linear fusion, BM25 for low-resource dialects, and indexing FAQ questions with their answers.
- [`examples/benchmark-thai/BENCHMARKING_LOG.md`](examples/benchmark-thai/BENCHMARKING_LOG.md): Thai. Covers embedder choice, `vectorMinScore`, and word segmentation, which did not help in this benchmark.

The results come from one corpus each. Treat them as starting points and measure on your own data.

## Examples

The [`examples/`](examples/) directory contains reference implementations:

| File | Description |
|------|-------------|
| [`playground.ts`](examples/playground.ts) | Full pipeline run against live infrastructure (creates and drops an isolated database) |
| [`recommend-setup.ts`](examples/recommend-setup.ts) | `recommendForLanguage` demo; no database or embedding API needed |
| [`create-store.ts`](examples/create-store.ts) | Creates and finalizes a store for another embedding model, configured by environment variables |
| [`nestjs-rag-module.ts`](examples/nestjs-rag-module.ts) | NestJS module wiring with Prisma and a Pino logger |
| [`nestjs-search.ts`](examples/nestjs-search.ts) | NestJS search service with multi-language support |
| [`nestjs-migrations.ts`](examples/nestjs-migrations.ts) | Running migrations on NestJS startup |
| [`nestjs-bullmq-reindex.ts`](examples/nestjs-bullmq-reindex.ts) | BullMQ worker for asynchronous re-indexing |
| [`nestjs-thai-segmenter.ts`](examples/nestjs-thai-segmenter.ts) and [`thai-segmenter/`](examples/thai-segmenter/) | HTTP `Segmenter` client and an attacut sidecar for Thai (run it on a private network only) |
| [`docker-compose.yml`](examples/docker-compose.yml) | Local Postgres with pgvector, VectorChord, pg_textsearch and pg_bigm, plus an embedding service |

## What this package does not include

- No job queue: use your own (pg-boss, BullMQ, etc.)
- No text builders: domain-specific text generation stays in consumer apps
- No CRUD routes: admin APIs for stop words and synonyms are consumer concerns
- No app config loading: tenant settings and feature flags are consumer concerns (stored pipeline configs cover index and search settings only)
- No NLP dependencies: stemming is delegated to Postgres

---

Built entirely by AI using [Claude Code](https://claude.ai/claude-code).

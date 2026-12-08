# Knowledge Agents additions (#1–#6): review plan

**Status:** approved 2026-12-07. Source brief: "pg-hybrid-rag: implementation brief for Knowledge Agents additions" (DRAFT, 2026-12-03, against v0.6.0 `d7e553e`).

## Summary
Six optional, backward-compatible capabilities so the Knowledge Agents work (clustering, duplicate checks, coverage checks) can run on the library: vector search from a vector or a stored row, indexing with precomputed embeddings, raw per-leg scores on results, vector export, time-based deletion, and a near-duplicate finder. Nothing existing changes behavior; a custom database adapter without a new method gets a clear "not supported" error.

## What you will get
- **Vector search (#1):** search from a vector you hold, or from a stored row's vector. No embedder call, no lexical legs. Returns chunks; `score` is cosine similarity.
- **Precomputed embeddings (#2):** `index()` takes one vector per chunk and skips the embedder.
- **Per-leg scores and ranks (#4):** fused results carry each leg's raw score and 1-based rank for the legs they appeared in.
- **Chunk index on results:** every result says which chunk of its source it is.
- **Time-based deletion (#5):** delete rows older than a cutoff for named source types, in short batches; migration 023 adds a `(tenant_id, source_type, created_at, id)` index.
- **Vector export (#3):** keyset pages over stored vectors inside a caller-given time window, with an opaque cursor.
- **Near-duplicate finder (#6):** closest other sources above a threshold, best chunk score per source.
- Optional `embeddingDimensions` setting on the Postgres adapter so a wrong-length vector fails with a clear message.
- Per item: reference docs, how-to where useful, CHANGELOG entry, mock tests, and EXPLAIN index-use + RLS integration cases.

## What will be built
| Part | What it does | Size | Built by |
|---|---|---|---|
| Dimension check | Optional adapter setting that rejects wrong-length vectors before SQL | S | a fast helper |
| Vector search (#1) | Shared vector-leg SQL for `search()` and the vector-only calls, stored-row reference, exclude-self | M | a careful helper |
| Precomputed embeddings (#2) | Accepts caller vectors, checks count and equal length, skips the embedder | S | a fast helper |
| Leg scores (#4) | Per-leg score and rank through RRF, linear fusion and reranking | M | a careful helper |
| Chunk index on results | Adds the chunk index to every result | S | a fast helper |
| Retention (#5) | Migration 023 and a batched delete loop, one short transaction per batch | M | a careful helper |
| Export (#3) | Keyset pages on `(created_at, id)`, cursor encode/check, vector parsing | M | a careful helper |
| Near-duplicates (#6) | Over-fetches via #1, groups chunks by source, applies the threshold | S | a careful helper |
| Integration cases | EXPLAIN + RLS checks for #1, #3, #5 against the real database | M | a careful helper |
| Docs + CHANGELOG | Reference pages, how-tos, release notes; `docs:check` passes | S | a fast helper |

## How it fits together
```mermaid
flowchart LR
  KA["Knowledge Agents worker"] --> P["Search pipeline"]
  KA --> I["Indexer"]
  KA --> X["Exporter"]
  P -->|"vector / stored row"| VS["Shared vector-leg SQL"]
  P -->|"fused results + leg scores"| F["Fusion"]
  P --> ND["Near-duplicate finder"]
  ND --> VS
  I -->|"precomputed vectors"| DB[("rag_documents")]
  I -->|"delete older than"| DB
  X -->|"keyset pages"| DB
  VS --> DB
```

## How it gets built
Built on one branch, then split into stacked commits (see Decisions). Commits stay local; no push or PR without asking.
```mermaid
flowchart TB
  subgraph W1["Wave 1, in parallel"]
    D["Dimension check"]
    A2["#2 Precomputed embeddings"]
    A4["#4 Leg scores + chunk index"]
    A5["#5 Retention + migration 023"]
  end
  D --> A1["#1 Vector search"]
  A1 --> A6["#6 Near-duplicates"]
  A5 --> A3["#3 Export (reuses 023 index)"]
  A1 --> IT["Integration EXPLAIN + RLS run"]
  A3 --> IT
  A5 --> IT
  A6 --> FR["Final review"]
  IT --> FR
```

## Decisions (as approved)
- Stored-row reference with several chunks: `reference: "all" | "mean" | "first"`, default `"all"` (search from every chunk of the reference, keep each hit's best score across them; one SQL statement, one index lookup per reference chunk). `"mean"` = mean of chunk vectors; `"first"` = chunk `'0'`. An explicit `chunkIndex` searches from exactly that chunk. #6 uses `"all"`. Primary use: duplicate and overlap checks.
- Reference row not found: throw a clear error | return empty.
- `vectorMinScore` for vector-only calls: default 0 | required.
- Export home: new `RagExporter` class (tenant + db only) | method on `RagIndexer`.
- Export window: `createdBefore` is **required**; docs show the nightly pattern `createdAfter = last cutoff`, `createdBefore = now − lag` | pin `now()`.
- Leg scores after rerank: the pipeline re-attaches `legScores`/`legRanks` to any reranked result missing them, matched exactly on `(sourceType, sourceId, chunkIndex)`; works for rerankers that spread or rebuild results. A result that also lost `chunkIndex` stays without leg scores (documented).
- Public fusion functions: a leg may carry an optional `name`; unnamed legs map by position (vector, keyword, fts) | pipeline only.
- `excludeSelf`: `"source"` (default; `true` means this) drops every chunk of the reference article | `"chunk"` drops only the reference chunk.
- Results carry an optional `chunkIndex`.
- Export page size 1000, cap 10000; a `pageSize` outside 1–10000 throws (no silent clamp). Retention batch 5000; a `batchSize` outside 1–50000 throws.
- One branch `superlite/knowledge-agents`, split at the end into stacked commits (foundation types/interfaces → #4 + chunk index → #2 → #1 → #6 → #5 → #3), each a PR opened in order. Benchmark regression run skipped by user decision (2026-12-07), although CLAUDE.md asks for it after adapter/SQL/fusion changes; ranking guarded instead by exact-SQL tests on every leg's ORDER BY/LIMIT/filters and the existing fusion fixtures.

## Backward compatibility (decided 2026-12-07)
- `legScores`, `legRanks`, `chunkIndex` are always on in `search()`, `applyRRF` and `applyLinearFusion` output. Additive, but exact-equality tests on results (consumers' and this repo's fixtures) must be updated. Release as 0.7.0 (minor) with a CHANGELOG "Behavior notes" section.
- Migration 023 is always applied (not gated). Its plain `CREATE INDEX` blocks writes to `rag_documents` while it builds; the migration header and CHANGELOG carry the same `CREATE INDEX CONCURRENTLY` note as migration 016.
- Everything else is additive: new `RagDatabase` members are optional (clear "not supported" error when missing), `embeddingDimensions` and `index()` `embeddings` are optional, no export renamed or removed, vector-leg SQL refactor asserted byte-identical.

## Risks
- `"all"` costs one index lookup per reference chunk (a 20-chunk article = 20 lookups in one statement); documented.
- Stored-row reference via subquery must still use the vector index; EXPLAIN suite verifies on IVFFlat and vchordrq, fallback is reading the vector first.
- Cursor carries Postgres's microsecond `created_at` text; the row's JS `createdAt` is ms-precision and not used for paging.
- Export over several source types sorts instead of reading index order; documented.
- Near-duplicate grouping can return fewer than `limit` sources; documented.
- Retention with `manageTransaction: false`: each batch is its own `withConnection`, so one short consumer transaction per batch.
- Integration suite needs the custom DB image via `podman compose up -d db`.

## Out of scope
#7 multi-language FTS; all-pairs duplicate mode; cluster/suggestion logic; `source_id` type change; npm publish; push or PRs until asked.

## How we will know it works
- `searchByVector` matches the vector leg of `search()` top-k order for the same vector and filters; embedder called zero times.
- `index()` with precomputed vectors never calls the embedder; count mismatch throws before any DB call.
- A result in two legs carries two scores and two ranks equal to the legs' SQL scores; existing fixtures pass unchanged.
- Retention deletes only matching rows across several batches; empty `sourceTypes` throws; EXPLAIN uses the new index.
- Export pages have no gaps or duplicates inside the window; a tampered cursor is rejected.
- Every integration case uses its intended index; RLS never leaks another tenant's rows.
- `typecheck`, `lint`, `bun test`, `docs:check`, `PG_INTEGRATION=1` pass; fresh final review clean.

## Rough time and cost
About 1.5–3 hours of agent time plus ~10 minutes of integration run (rough, until the machine plan is linted).

# RagPipeline

`RagPipeline` runs a hybrid search for one tenant: it prepares the query, embeds it, runs the three search legs through a [`RagDatabase`](/reference/interfaces), fuses the results, and optionally reranks them. This page covers the constructor, `search()`, `searchWithDiagnostics()`, `searchByVector()`, `similarTo()`, `findNearDuplicates()`, every search option, the processing order, and what throws.

```ts
import {
  CachingStopWordsLoader,
  CachingSynonymLoader,
  PostgresRagDatabase,
  RagPipeline,
} from "pg-hybrid-rag";

const pipeline = new RagPipeline({
  tenantId,
  db: new PostgresRagDatabase(txProvider),
  embedder,
  stopWords: new CachingStopWordsLoader({ txProvider }),
  synonyms: new CachingSynonymLoader({ txProvider }),
  logger,
});

const results = await pipeline.search("how do I reset my password", { language: "en" });
```

## Constructor

<!-- no-check -->
```ts
new RagPipeline(config: RagPipelineConfig)
```

A pipeline is bound to one tenant. Create one per tenant, or one per request.

### RagPipelineConfig

| Field | Type | Default | Description |
|---|---|---|---|
| `tenantId` | `string` | required | Tenant whose rows are searched. Passed to every provider call. With `PostgresRagDatabase` it must be a UUID string (the `tenant_id` column is `UUID`); other values fail with `invalid input syntax for type uuid`. |
| `db` | `RagDatabase` | required | Runs the three search legs. Usually a [`PostgresRagDatabase`](/reference/postgres-rag-database). |
| `embedder` | `EmbeddingProvider` | required | Embeds the query with `embedQuery()`. See [`OpenAiCompatibleEmbedder`](/reference/embedder). |
| `normalizer` | `Normalizer` | none | Lexical normalizer applied to the keyword/FTS query only, never to the embedded query. Use the same normalizer on `RagIndexer`. |
| `segmenter` | `Segmenter` | none | Word segmenter applied to the keyword/FTS query only. Use the same instance on `RagIndexer`, `Chunker` and `PostgresRagDatabase`. |
| `stopWords` | `StopWordsProvider` | none | Stop words removed from the keyword/FTS query. See [`CachingStopWordsLoader`](/reference/loaders). |
| `synonyms` | `SynonymProvider` | none | Synonym lookup passed to the FTS leg. See [`CachingSynonymLoader`](/reference/loaders). |
| `reranker` | `RerankerProvider` | none | Cross-encoder used when a search sets `rerank: true`. |
| `logger` | `RagLogger` | no-op | Receives `warn` and optional `debug` calls. |
| `tracer` | `RagTracer` | no-op | Receives the spans listed in [Tracing](#tracing). |
| `filterModel` | `FilterModelProvider` | none | Generates a metadata filter from the query when a search sets `autoFilter: true`. See [`OpenAiCompatibleFilterModel`](/reference/metadata-catalog#openaicompatiblefiltermodel). |
| `metadataCatalog` | `MetadataCatalogProvider` | none | Tenant catalog passed to the filter model. Required with `filterModel` for `autoFilter`. See [`CachingMetadataCatalog`](/reference/metadata-catalog). |
| `filterTimeoutMs` | `number` | `3000` | Total deadline in milliseconds for filter generation: catalog `describe()` plus the model call. On expiry the model's `ctx.signal` is aborted, the generated filter is dropped (`generatedFilterStatus: "error"`) and the search continues without it. `0` disables the deadline. |
| `filterLimits` | `Partial<FilterLimits>` | `DEFAULT_FILTER_LIMITS` | Overrides for the filter validation limits, merged over the defaults (`maxDepth` 5, `maxConditions` 32, `maxListSize` 50, `maxStringLength` 256). Applied to both the explicit `filter` and a generated filter. Each value must be a positive integer; the constructor throws `filterLimits.<name> must be a positive integer (got X)` otherwise. See [Filter grammar](/reference/filter-grammar#validation). |
| `languageDetector` | `LanguageDetector` | none | Detects the query language for searches with `language: "auto"`. See [`EldLanguageDetector`](/reference/utilities#eldlanguagedetector). |
| `languageDetectionTimeoutMs` | `number` | `500` | Deadline in milliseconds for `languageDetector`. On expiry the language is treated as unknown. `0` disables it. |
| `queryTranslator` | `QueryTranslator` | none | Translates the query for each `fallbackLanguages` step in another language. See [`OpenAiCompatibleTranslator`](/reference/utilities#openaicompatibletranslator). |
| `queryTranslationTimeoutMs` | `number` | `1500` | Deadline in milliseconds per `queryTranslator` call. On expiry the original query is used. `0` disables it. |
| `searchDefaults` | `Partial<RagSearchOptions>` | none | Options applied to every `search` and `searchWithDiagnostics` call. See [searchDefaults](#searchdefaults). |

The interfaces are described on [Interfaces](/reference/interfaces).

### Constructor errors

| Condition | Error |
|---|---|
| `filterTimeoutMs`, `languageDetectionTimeoutMs` or `queryTranslationTimeoutMs` is negative, not finite, or greater than `2147483647` | `Error`: `<name> must be a non-negative number up to 2147483647 (0 disables); got <value>` |

### searchDefaults

Without `searchDefaults`, call options are used as they are. With it, a call's own options win and an option that is `undefined` keeps the default. A call that passes `languages` drops the default `language`, `languages`, `fallbackLanguages`, `minMatch` and `fallbackMinMatch`; a call that passes `fallbackLanguages` drops the default `languages`. The object is copied at construction. `searchByVector`, `similarTo` and `findNearDuplicates` do not use it.

## Methods

### search()

<!-- no-check -->
```ts
search(query: string, options?: RagSearchOptions): Promise<RagResult[]>
```

Runs a search and returns the ranked results. Equivalent to `(await searchWithDiagnostics(query, options)).results`.

| Parameter | Type | Description |
|---|---|---|
| `query` | `string` | The user's query text. |
| `options` | `RagSearchOptions` | See [Search options](#search-options). `language` (or a single-entry `languages`) is required in practice. |

Returns `RagResult[]`, best first. Each result has `content`, `sourceType`, `sourceId`, `score`, `metadata` and `attributes`, plus `chunkIndex`, `legScores` and `legRanks`; see [Types](/reference/types). `score` is the fusion score, or the reranker's score when reranking ran (with `rerankVectorGap`, only on the results that were reranked). `legScores` are the raw per-leg scores and `legRanks` the 1-based per-leg ranks for the legs (`vector`, `keyword`, `fts`) that returned the chunk.

### searchWithDiagnostics()

<!-- no-check -->
```ts
searchWithDiagnostics(
  query: string,
  options?: RagSearchOptions,
): Promise<{ results: RagResult[]; diagnostics: SearchDiagnostics }>
```

Runs the same search as `search()` and also returns how the metadata filters and the language fallback were handled.

| `SearchDiagnostics` field | Type | Description |
|---|---|---|
| `explicitFilter` | `FilterExpression \| null` | The `filter` option as passed, or `null`. |
| `generatedFilter` | `unknown \| null` | Raw filter-model output before validation, or `null`. |
| `generatedFilterStatus` | `"not_requested" \| "none" \| "applied" \| "invalid" \| "error"` | `not_requested`: `autoFilter` was off. `none`: the model returned `null` or `undefined`. `applied`: the generated filter passed validation and was used. `invalid`: it failed validation and was dropped. `error`: the model or catalog threw, or the deadline expired. |
| `generatedFilterErrors` | `string[]` | Present only for `invalid` (validation messages) and `error` (the error as a string). |
| `retriedWithoutGeneratedFilter` | `boolean` | `true` when the search was re-run without the generated filter (see `autoFilterRetryOnEmpty`). The status stays `applied` after a retry. |
| `languageFallback` | `LanguageFallbackDiagnostics` | Present only when `fallbackLanguages` was set. See below. |

| `LanguageFallbackDiagnostics` field | Type | Description |
|---|---|---|
| `queryLanguage` | `string \| null` | The query's language code, or `null` when detection was unsure or failed. |
| `detection` | `"explicit" \| "detected" \| "unknown" \| "error"` | `explicit`: the caller passed a code. `unknown`: the detector was unsure. `error`: it threw or timed out. |
| `matchedLanguage` | `string \| null` | `language` of the step that answered, or `null`. |
| `steps` | `LanguageStepDiagnostics[]` | The languages searched, in order. After a retry without the generated filter, only the retry's steps. |

| `LanguageStepDiagnostics` field | Type | Description |
|---|---|---|
| `language`, `languages` | `string`, `string[]` | The code used to process the query, and the document codes searched. |
| `translation` | `"not_requested" \| "applied" \| "error"` | `error`: translation failed and the original query was used. |
| `translatedQuery` | `string` | Present only for `applied`. |
| `topScores` | `MatchThresholds` | Best `vector`, `keyword` and `reranker` score seen, before `minMatch`. Without a `reranker` threshold, only results that passed the leg thresholds are reranked, so `reranker` covers only those. A scorer that returned nothing is absent. |
| `matchCount` | `number` | Results the step returned. |

```ts
const { results, diagnostics } = await pipeline.searchWithDiagnostics(
  "pricing pages updated this year",
  { language: "en", autoFilter: true },
);

if (diagnostics.generatedFilterStatus === "invalid") {
  logger.warn({ errors: diagnostics.generatedFilterErrors }, "Generated filter dropped");
}
```

### searchByVector()

<!-- no-check -->
```ts
searchByVector(vector: number[], options?: VectorSearchOptions): Promise<RagResult[]>
```

Vector-only search with a caller-supplied embedding. It does not embed anything and does not run the keyword or full-text legs, so no query preparation (normalization, stop words, synonyms) applies. `score` is cosine similarity (not a fusion score), results are best first, and `legScores` / `legRanks` are not set.

| Option (`VectorSearchOptions`) | Type | Default | Description |
|---|---|---|---|
| `topK` | `number` | `5` | Maximum results. Integer from 1 to 1000. |
| `vectorMinScore` | `number` | `0` | Minimum cosine similarity, from -1 to 1. Unlike hybrid `search`, the default is `0`, not `0.8`. |
| `sourceTypes`, `sourceIds`, `languages` | `string[]` | none | Scope filters. Values must not contain a comma. |
| `filter` | `FilterExpression` | none | Attribute filter, validated against `filterLimits` before any SQL. |

Throws:

- `CapabilityUnsupportedError` when `db.vectorSearch` is not implemented.
- `Error` when `vector` is empty or holds a non-finite number, `topK` is not an integer from 1 to 1000, or `vectorMinScore` is not a finite number from -1 to 1.
- `AttributeFiltersUnsupportedError` when `filter` is set and `db.supportsVectorAttributeFilters` is not `true`.
- `FilterValidationError` when `filter` is invalid.
- With `PostgresRagDatabase`, an error when the vector length does not match `embeddingDimensions` (if set).

```ts
const queryVector: number[] = await embedder.embedQuery("how do I reset my password");
const similar = await pipeline.searchByVector(queryVector, { topK: 5, vectorMinScore: 0.5 });
```

### similarTo()

<!-- no-check -->
```ts
similarTo(ref: SourceReference, options?: SimilarToOptions): Promise<RagResult[]>
```

Nearest neighbors of an already-indexed source or chunk, using its stored embeddings. Accepts the same options as `searchByVector` plus `excludeSelf`.

| `SourceReference` field | Type | Description |
|---|---|---|
| `sourceType`, `sourceId` | `string` | The reference source. |
| `chunkIndex` | `string` | Use this chunk only. |
| `reference` | `"all" \| "mean" \| "first"` | Default `"all"`. `"all"` searches with each chunk of the source (at most the first 20, in chunk-index order) and keeps each hit's best score; `"mean"` searches with the average of the source's embeddings; `"first"` uses chunk `"0"`. |

`excludeSelf` is `true` or `"source"` (default) to omit chunks of the reference source, `"chunk"` to omit only the reference chunks used as the query (the one chunk when `chunkIndex` is set or `reference` is `"first"`, otherwise all chunks of the source), `false` to keep them. Any other value throws `Error`. Rows of the same source type with no `sourceId` are never treated as part of the reference source.

Cost: `"all"` runs one nearest-neighbor lookup per reference chunk, so its cost grows with the number of chunks up to a cap of 20. A source with more than 20 chunks is searched by its first 20 only; later chunks do not contribute matches. For long sources, `"mean"` covers every chunk in one lookup, and `"first"` is cheapest.

Throws the same errors as `searchByVector` (except vector validation), and `ReferenceNotFoundError` when the reference source or chunk has no rows for the tenant.

```ts
const related = await pipeline.similarTo(
  { sourceType: "faq", sourceId: "u1", reference: "mean" },
  { topK: 5, excludeSelf: "source" },
);
```

### findNearDuplicates()

<!-- no-check -->
```ts
findNearDuplicates(ref: VectorReference, options: NearDuplicateOptions): Promise<NearDuplicate[]>
```

Finds sources whose best chunk scores at or above `threshold` against the reference. `ref` is `{ vector }` or a `SourceReference`. Results hold one entry per source (its best chunk), highest score first. A source reference never returns its own source.

| `NearDuplicateOptions` field | Type | Default | Description |
|---|---|---|---|
| `threshold` | `number` | required | Cosine similarity from `0` to `1`. |
| `limit` | `number` | `10` | Maximum entries. Positive integer. |
| `sourceTypes` | `string[]` | none | Restrict candidates. |
| `filter` | `FilterExpression` | none | Attribute filter. |

The method fetches up to `limit * 5` chunks (capped at 1000) and groups them by source, so when many chunks of one source match, fewer than `limit` entries can come back even though more qualifying sources exist. Source references are searched with `reference: "all"` (the `reference` field of `ref` is overridden), so the `"all"` cost note and 20-chunk cap above apply. A `chunkIndex` on `ref` is kept. Throws what `searchByVector` throws, plus `ReferenceNotFoundError`, and `Error` for an invalid `threshold` or `limit`.

```ts
const duplicates = await pipeline.findNearDuplicates(
  { sourceType: "faq", sourceId: "u1" },
  { threshold: 0.95 },
);
```

## Search options

`RagSearchOptions` fields. All are optional at the type level.

### Query and scope

| Option | Type | Default | Description |
|---|---|---|---|
| `language` | `string` | none | Query language code (for example `"en"`, `"fr-FR"`). Selects the FTS stemming config, BM25 index group and CJK keyword path, and is passed to the normalizer and segmenter. If unset, a single-entry `languages` is used instead. If neither is set, the search throws. With `fallbackLanguages`, `"auto"` detects it. |
| `languages` | `string[]` | none | Restrict all three legs to rows whose `language` is in this list. Omit for cross-language search. Values must not contain a comma. |
| `sourceTypes` | `string[]` | none | Restrict all three legs to these `source_type` values. Values must not contain a comma. |
| `sourceIds` | `string[]` | none | Restrict all three legs to these `source_id` values (compared as text against the `UUID` column). Values must not contain a comma. |
| `filter` | `FilterExpression` | none | Typed attribute filter applied in all three legs. Validated before any embedding or database work. See [Filter grammar](/reference/filter-grammar). |
| `normalizer` | `{ normalize(text: string, language: string): string }` | none | Synchronous per-search query rewriter (for example abbreviation expansion). Unlike the config `normalizer`, its output feeds the embedding, the reranker and the lexical legs. |

### Language fallback

See [Fall back to other languages](/how-to/multilingual-search#fall-back-to-other-languages) for usage and starting values.

| Option | Type | Default | Description |
|---|---|---|---|
| `fallbackLanguages` | `string[]` | none | Languages to search in order, one step at a time, after the query's own language. The search returns the results of the first step that has a match, or `[]`. A base code also covers its regional variants listed under [Language codes](/reference/languages#language-codes); a regional code also covers its base, in a separate step when the regional code is not on that list. No code is searched twice. Cannot be combined with `languages`. |
| `minMatch` | `MatchThresholds` | none | `{ vector?, keyword?, reranker? }`. Results that do not reach it are dropped. Required with `fallbackLanguages`, with at least `vector` or `keyword`. `reranker` decides alone when it is set and reranking succeeded; otherwise a result passes on `vector` or `keyword`. |
| `fallbackMinMatch` | `MatchThresholds` | `minMatch` | Overrides `minMatch` field by field for steps in a language other than the query's, and for every step when the query's language is unknown. |

Scores come from `RankedCandidate.score`, so a custom `RagDatabase` must set it for `vector` and `keyword` thresholds to work.

### Retrieval and thresholds

| Option | Type | Default | Description |
|---|---|---|---|
| `topK` | `number` | `5` | Number of results to return. |
| `candidateMultiplier` | `number` | `2` | Each leg fetches up to `topK * candidateMultiplier` candidates. |
| `vectorMinScore` | `number` | `0.8` | Minimum cosine similarity for the vector leg. Rows below it are excluded before fusion. The default suits e5-family embedders; other embedders often need a lower value. Validate on your own corpus. |
| `keywordMinScore` | `number` | `0.35` | Minimum keyword-leg score: pg_trgm `word_similarity`, or query-bigram coverage on the pg_bigm (CJK) path. |

### Fusion

| Option | Type | Default | Description |
|---|---|---|---|
| `fusion` | `"rrf" \| "linear"` | `"rrf"` | `rrf`: Reciprocal Rank Fusion, rank only. `linear`: per-leg score normalization plus a weighted sum. |
| `fusionNormalizer` | `"minmax" \| "l2"` | `"minmax"` | Per-leg normalization for `fusion: "linear"`. Ignored for `rrf`. |
| `vectorWeight` | `number` | `1` | Weight of the vector leg. See the note below the table. |
| `keywordWeight` | `number` | `1` | Weight of the keyword leg. |
| `ftsWeight` | `number` | `1` | Weight of the FTS leg. |
| `rrfK` | `number` | `60` | RRF constant. A row at 1-based rank `r` in a leg contributes `weight / (rrfK + r)`. |
| `minRelevance` | `number` | none | Drop fused results scoring below `minRelevance` times the top fused score (0 to 1). `0` or unset disables it. Applied before reranking. |

A weight multiplies each row's contribution from that leg: `weight / (rrfK + rank)` for RRF, `weight * normalizedScore` for linear fusion. A weight of exactly `0` disables the leg: the pipeline passes it in `HybridSearchParams.skipLegs`, `PostgresRagDatabase` returns no rows for it without taking a connection or running its SQL, and the pipeline discards any rows a database returns for it anyway. Its candidate count is then `0`. The query is still embedded when `vectorWeight` is `0`. Negative weights are not validated.

The fusion functions are also exported as `applyRRF` and `applyLinearFusion`; see [Utilities](/reference/utilities). For the trade-offs, see [Fusion and reranking](/explanation/fusion-and-reranking).

### Reranking

| Option | Type | Default | Description |
|---|---|---|---|
| `rerank` | `boolean` | `false` | Rerank the fused results with the configured `reranker`. If no reranker is configured, the search runs without reranking and does not throw. |
| `rerankCandidates` | `number` | `topK` | Number of fused candidates sent to the reranker: `max(topK, rerankCandidates)`. Bounded by what the legs return. Only used when reranking runs. |
| `rerankVectorGap` | `number \| null` | none | Rerank only candidates whose vector score is within this distance of the best candidate's. The rest follow in fused order. See [Rerank only close candidates](/how-to/rerank#rerank-only-close-candidates). `null` turns off a gap from `searchDefaults`. |
| `rerankerMinRelativeScore` | `number` | `0.01` | Drop reranked results scoring below this fraction of the top reranked score. Skipped when the top score is not positive. `0` disables it. |
| `rerankerMinAbsoluteScore` | `number` | `0` | Drop reranked results scoring below this value, in the reranker's own units. `0` (or any value not above 0) disables it. |

Per-leg stats and reranking: rerankers usually return new objects, which drop `legScores` and `legRanks`. After the reranker returns, the pipeline copies both fields back from the fused candidate with the same `sourceType`, `sourceId` and `chunkIndex`. Limits: a result without a `chunkIndex`, a result whose key is shared by several fused rows (for example rows with no `sourceId` and the same `chunkIndex`), or one whose key matches no fused candidate (for example a reranker that rewrites `sourceId` or `chunkIndex`), gets nothing back; a field the reranker already set is kept. The restored values describe the fusion step, not the reranker: `score` is the reranker's.

The reranker is called as `reranker.rerank(naturalQuery, candidates, topK)`. The pipeline drops results that do not clear both active floors, sorts the rest by reranker score descending, and keeps the first `topK`, so it returns at most `topK` results even when the reranker returns more.

### Metadata auto-filter

| Option | Type | Default | Description |
|---|---|---|---|
| `autoFilter` | `boolean` | `false` | Ask `filterModel` for a filter, validate it against the tenant catalog with `rejectUnknownKeys` and `enforceAllowedValues`, and AND it with `filter`. Requires `filterModel` and `metadataCatalog` on the config. |
| `autoFilterRetryOnEmpty` | `boolean` | `true` | When an applied generated filter leaves all three legs empty, run the legs once more with only the explicit `filter`, reusing the query embedding. |

## Processing order

`searchWithDiagnostics()` (and so `search()`) runs these steps in order:

1. **Resolve the query language.** `language`, else the single entry of `languages`. Throws if neither is set.
2. **Check filters.** Validate `filter` against `filterLimits` (throws `FilterValidationError`), then throw `AttributeFiltersUnsupportedError` if `filter` is set and `db.supportsAttributeFilters` is not `true`. With `autoFilter`, throw if `filterModel` or `metadataCatalog` is missing, then throw `AttributeFiltersUnsupportedError` if `db.supportsAttributeFilters` is not `true`. All of this happens before any embedding or database work.
3. **Load stop words** with `stopWords.loadMerged()` when the provider has it, else `stopWords.load()` merged across languages.
4. **Clean the query.** Lowercase, split on whitespace, strip trailing punctuation from each word (see `stripTrailingPunctuation` on [Utilities](/reference/utilities)), drop empty words, join with single spaces.
5. **Per-search normalizer.** Apply `options.normalizer`. If the output is blank, keep the input. The result is the *natural query*, used for the embedding and the reranker.
6. **Build the lexical query** from the natural query, for the keyword and FTS legs only:
   1. config `normalizer` (awaited),
   2. config `segmenter` (awaited),
   3. stop-word removal.

   Each step falls back to its input when its output is blank, so the lexical query is never empty because of these steps.
7. **In parallel:** embed the natural query with `embedder.embedQuery()`, load synonyms with `synonyms.load()`, and, with `autoFilter`, generate a filter from the original `query` string (bounded by `filterTimeoutMs`).
8. **Combine filters.** Explicit and generated filters are combined as `{ and: [explicit, generated] }`; either alone is used as is.
9. **Search.** Call `db.hybridSearch()` with the lexical query, the embedding, the synonym lookup, the query language, `candidateLimit = topK * candidateMultiplier`, the thresholds, the filters, and `skipLegs` (the legs whose weight is `0`, when there are any). Rows returned for a skipped leg are discarded.
10. **Retry on empty.** If the generated filter was applied, `autoFilterRetryOnEmpty` is not `false`, and all three legs returned nothing (after discarding skipped legs), search again with only the explicit filter.
11. **Fuse** the vector, keyword and FTS rows (in that order, with weights `vectorWeight`, `keywordWeight`, `ftsWeight`) by RRF or linear fusion, keeping `topK` results, or `max(topK, rerankCandidates ?? topK)` when reranking runs. Rows are deduplicated by chunk id.
12. **Relevance cutoff.** Apply `minRelevance`.
13. **Rerank** when `rerank` is `true` and a reranker is configured, then apply the reranker floors, sort by reranker score descending and keep the first `topK`. With `rerankVectorGap`, only close candidates are sent, the others are added after them before the cut to `topK`, and the reranker is not called when only one is close (unless `rerankerMinAbsoluteScore` or a `reranker` match threshold is set; the others are then dropped). If the reranker throws, the pipeline logs a warning and returns the first `topK` results of the fused list from step 12 instead.

With `fallbackLanguages`, step 1 also checks the fallback options and, for `language: "auto"`, the detector runs after step 3. Steps 4 to 13 then run once per language, with these differences:

- The query is translated first when the step is in another language and a `queryTranslator` is configured.
- `options.normalizer` receives the language the text is written in. The config `normalizer` and `segmenter` receive the step's language.
- Embeddings are reused when the natural query is unchanged. Synonyms and the generated filter are loaded once.
- When the leg scores decide the match, every fused candidate is checked before `minRelevance` and the cut to `topK` (or to the rerank depth). The same applies when the reranker fails.
- Step 10 applies to the whole chain: it is re-run without the generated filter only if no language returned a row.

Stop words, synonyms, the config normalizer and the segmenter never touch the embedded query. Synonyms are expanded only by the FTS strategy; the keyword leg matches the lexical query without expansion.

## Errors

| Thrown from | Condition | Error |
|---|---|---|
| `search`, `searchWithDiagnostics` | No `language` and `languages` is not a single entry | `Error` starting `RagPipeline.search requires an explicit query language` |
| | Invalid or contradictory `fallbackLanguages`, `minMatch` or `fallbackMinMatch`, or `language: "auto"` without `fallbackLanguages` or a `languageDetector` | `Error` naming the option |
| | `rerankVectorGap` is negative or not finite | `Error` naming the option |
| | `filter` is invalid | `FilterValidationError` (see [Errors](/reference/errors#filtervalidationerror)) |
| | `filter` or `autoFilter` is set and `db.supportsAttributeFilters !== true` | `AttributeFiltersUnsupportedError` |
| | `autoFilter` is set without both `filterModel` and `metadataCatalog` | `Error` starting `autoFilter requires both` |
| | The stop-word or synonym provider rejects | The provider's error |
| | The embedder rejects | The embedder's error, for example `EmbeddingApiError` |
| | The database rejects | The database's error. `PostgresRagDatabase` throws an `AggregateError` when any leg fails, including a comma in a `sourceTypes`, `sourceIds` or `languages` value. |
| `searchByVector`, `similarTo`, `findNearDuplicates` | `db.vectorSearch` is not implemented | `CapabilityUnsupportedError` |
| `similarTo`, `findNearDuplicates` | The reference source or chunk does not exist for the tenant | `ReferenceNotFoundError` |

These failures do not throw:

| Failure | Behavior |
|---|---|
| Filter model or catalog throws, or `filterTimeoutMs` expires | `generatedFilterStatus: "error"`, one `logger.warn`, search continues without the generated filter. |
| Generated filter fails validation | `generatedFilterStatus: "invalid"`, one `logger.warn`, search continues without it. |
| Language detector throws, or its deadline expires | `detection: "error"`, one `logger.warn`, the search starts at the first fallback language. |
| Query translator throws, returns blank text, or its deadline expires | `translation: "error"` on that step, one `logger.warn`, the step uses the original query. |
| Reranker throws | One `logger.warn` (`Reranker failed, falling back to RRF results`), the first `topK` fused results returned with their `legScores` and `legRanks` intact. |

## Tracing

With a `tracer`, each search opens these spans:

| Span | Attributes |
|---|---|
| `rag-pipeline.search` | `tenantId`, `topK`, `searchMode` (`hybrid-rrf-3way` or `hybrid-linear-3way`), `language`, `normalizerApplied`, `orthographicNormalizerApplied`, `segmenterApplied`, `stopWordsApplied`, `generatedFilterStatus`, `synonymsApplied`, `retriedWithoutGeneratedFilter`, `fusion`, `rerankerApplied`, `vectorCandidates`, `keywordCandidates`, `ftsCandidates`, `resultCount` |
| `rag.languageStep` | One per language with `fallbackLanguages`. Holds the search attributes above plus `translated`; `rag-pipeline.search` then has `tenantId`, `topK`, `searchMode`, `language` (or `unknown`), `languageDetection`, `matchedLanguage` (or `none`), `languagesTried`, `retriedWithoutGeneratedFilter` and `resultCount`. |
| `rag.embedQuery` | none |
| `rag.dbSearch` | none. Opened once per database call, so twice after a retry. |
| `rag.rerank` | `inputCount`; then `outputCount` on success, or `error: true` when the reranker throws |

`normalizerApplied`, `orthographicNormalizerApplied` and `segmenterApplied` are set only when the step runs. `stopWordsApplied` is `true` only when stop-word removal dropped at least one word from the lexical query. See [Observability](/how-to/observability).

## Related

- [RagIndexer](/reference/rag-indexer)
- [PostgresRagDatabase](/reference/postgres-rag-database)
- [Tune relevance](/how-to/tune-relevance)
- [Rerank results](/how-to/rerank)
- [Generate filters automatically](/how-to/auto-filter)
- [Hybrid search](/explanation/hybrid-search)

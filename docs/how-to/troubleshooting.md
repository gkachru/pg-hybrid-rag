# Troubleshoot searches

Find your symptom below. Each entry lists the likely causes, most common first, and how to confirm them.

Two things make most problems visible, so set them up first:

- **A `logger`.** Reranker, translator, language-detector and filter-model failures don't stop a search. The pipeline falls back and logs a `warn`; without a logger you see nothing. See [Monitor searches](/how-to/observability).
- **The leg details on each result.** `legRanks` and `legScores` show which searches found it:

```ts
const results = await pipeline.search(query, { language: "en" });
for (const r of results) {
  console.log(r.score.toFixed(4), r.sourceId, r.legRanks, r.legScores);
}
```

## Search results

### No results at all

| Likely cause | How to confirm | Fix |
| --- | --- | --- |
| The language code doesn't match the stored one | `SELECT language, count(*) FROM rag_documents GROUP BY 1` | Codes are compared exactly: `languages: ["spa"]` finds nothing in documents stored as `es`. Use the stored code. |
| Row-level security hides the rows | The same query returns rows as a superuser and none as the application role | Set `app.current_tenant_id` in every transaction. See [What fails closed](/how-to/multi-tenancy-rls#what-fails-closed). |
| Wrong `tenantId` | Compare it with `SELECT DISTINCT tenant_id FROM rag_documents` | Use the same UUID for indexing and searching. |
| `vectorMinScore` is too high and no words match | Search again with `vectorMinScore: 0` | [Calibrate it](/how-to/tune-relevance#calibrate-vectorminscore-for-your-embedder). |
| A filter excludes everything | Search again without `filter`, `sourceTypes` and `sourceIds` | Rows indexed without attributes match only `not` and `exists: false`. See [Filter by metadata](/how-to/filter-by-metadata). |
| `minMatch` rejects every language | `diagnostics.languageFallback.matchedLanguage` is `null` | See [Language fallback](#language-fallback). |

### Results never come from the vector leg

`legRanks.vector` is missing on every result, and paraphrased questions find nothing.

- **`vectorMinScore` is too high for your model.** The default, `0.8`, suits e5-family models. Others, such as `bge-m3`, score good matches well below it, and the leg then returns nothing without an error. See [Calibrate vectorMinScore](/how-to/tune-relevance#calibrate-vectorminscore-for-your-embedder).
- **`vectorWeight` is `0`**, which turns the leg off.

### Results never come from the full-text leg

`legRanks.fts` is missing for full questions but present for one- or two-word queries. This is expected with the default strategy: `TsvectorFts` requires every query word that is left after stop-word removal to appear in the chunk. The other two legs still answer the question. To make the leg contribute more:

- Switch to [BM25](/how-to/bm25), which matches on any of the words.
- Add [stop words](/how-to/stop-words-and-synonyms) for filler such as "please" or "how do I".

If short queries miss too, check that the query's `language` has the same stemming as the documents'. See [Languages](/reference/languages).

### Good chunks are missing, or fewer rows come back than expected

- **The IVFFlat index was built on an empty table.** Rebuild it after your first bulk load. See [Tune the vector index](/how-to/tune-vector-index#rebuild-the-ivfflat-index-after-loading-data).
- **A selective filter removes the candidates the index picked.** Turn on [iterative scans](/how-to/tune-vector-index#turn-on-iterative-scans-for-selective-filters).
- **Connection pinning is broken**, so the index settings don't apply. See [Check that pinning works](/how-to/connect-database-driver#check-that-pinning-works).
- **A cutoff drops them.** Check `minRelevance`, `rerankerMinRelativeScore` (default `0.01`) and `rerankerMinAbsoluteScore`.

### Unrelated results come back

This is normal without a cutoff: vector search returns the nearest chunks, relevant or not. `minRelevance` doesn't help, because it only compares results with each other. Use a reranker with an absolute floor; see [Drop unrelated results](/how-to/rerank#drop-unrelated-results).

### Reranking has no effect

- **`rerank: true` is missing on the search, or `reranker` on the pipeline.** Both are needed, and neither omission throws.
- **The reranker fails.** Look for the warning "Reranker failed, falling back to RRF results". Common causes are [TEI's batch limit](/how-to/rerank#match-tei-s-batch-limit) and, on llama.cpp, [a chunk that is too long](/how-to/rerank#use-a-llama-cpp-server).
- **It has nothing to reorder.** By default it sees only `topK` candidates. Raise [`rerankCandidates`](/how-to/rerank#rerank-a-deeper-candidate-set).

## Language fallback

Start with the diagnostics. They show what was detected and how close each language came:

```ts
const { diagnostics } = await pipeline.searchWithDiagnostics(query, {
  language: "auto",
  fallbackLanguages: ["ar", "en"],
  vectorMinScore: 0.3,
  minMatch: { vector: 0.5, keyword: 0.9 },
});

const fallback = diagnostics.languageFallback;
console.log(fallback?.detection, fallback?.queryLanguage, "answered by", fallback?.matchedLanguage);
for (const step of fallback?.steps ?? []) {
  console.log(step.language, step.languages, step.translation, step.topScores, step.matchCount);
}
```

### The wrong language answers

| What you see | Cause | Fix |
| --- | --- | --- |
| An early step has `matchCount` above 0 with an unrelated result | Its threshold is too low, so the chain stops there | Raise `minMatch` for the query's language, or `fallbackMinMatch` for the others. A reranker separates good matches from bad ones much better than the vector score. |
| `queryLanguage` is wrong | The detector guessed wrong, which happens with short queries | Pass a known `language`, such as the user's locale. Limit the detector to the languages you expect. |
| `detection` is `unknown` | The detector was unsure, as with "iPhone 15" | Expected: the search starts at the first fallback. |
| `detection` is `error` | The detector threw or exceeded `languageDetectionTimeoutMs` | Read the logged warning. |

### No language answers, but the content exists

- **The step for that language is missing or searched other codes.** Check `steps[].languages`. A base code such as `pt` doesn't cover an unlisted variant such as `pt-BR`; list both.
- **The score is just below the threshold.** Compare `topScores` with your thresholds. Correct matches get much lower reranker scores across languages, so set `fallbackMinMatch.reranker` lower than `minMatch.reranker` when you don't translate.
- **`topScores.reranker` is missing.** Reranking was off or failed, or `rerankVectorGap` left one close candidate and no `reranker` threshold was set. `vector` and `keyword` decided.
- **Only the full-text leg found it.** Full-text hits never count as a match, because their scores have no fixed scale.

### Translations are never used

`steps[].translation` is `error`, and the log says "Query translation failed; searching with the original query".

- **The model is slower than the timeout.** The default `queryTranslationTimeoutMs` is `1500`. Measure your model's latency; use a faster model, or raise the timeout if your users can wait.
- **The endpoint returns an error.** The warning's `error` field holds the status and response.

`not_requested` means no translator is configured, or the step is in the query's own language.

## Saved pipelines and stores

### An activated version has no effect

- **The cache has not expired.** Other processes pick up an activation within `cacheTtlMs` (30 seconds by default). `factory.invalidate(tenantId, name)` clears the cache of the current process.
- **The code holds an old pipeline.** An object returned by `load()` never changes. Call `load()` for each request.
- **A connection's URL or key changed.** Built providers keep the old one until you restart or call `factory.invalidate()` with no arguments.
- **The new version has another chunker.** It applies only to documents indexed after the change. Index the existing ones again.

### New documents are missing after a switch to another store

- **They were written to the previous store.** Load the indexer with `{ fresh: true }`, and index the affected documents again. See [Load, index and search](/how-to/saved-pipelines#_5-load-index-and-search).
- **The store was filled before they were added.** Documents that change while you fill a new store must be written to both stores. See [Try a new model or chunker](/how-to/multiple-embedding-models#try-a-new-model-or-chunker).

### Searches fail or find little after `adopt()`

`adopt()` checks the dimensions only. If the embedder, prefixes, normalizer or segmenter you described differ from the ones that wrote the rows, queries and documents no longer match. Compare them with the code that indexed the documents.

## Error messages

| Message | Cause and fix |
| --- | --- |
| `RagPipeline.search requires an explicit query language` | Pass `language`, or a single-entry `languages`. |
| `vectorMinScore (0.8) must not exceed minMatch.vector (…)` | With `fallbackLanguages`, set `vectorMinScore` at or below your thresholds. |
| `fallbackLanguages requires minMatch` | Set thresholds; without them the first language would almost always answer. |
| `different vector dimensions 384 and 1024` | The embedding model doesn't match the column. The first number is the stored dimension. See [Change the embedding dimension](/how-to/configure-embeddings#change-the-embedding-dimension). |
| `invalid input syntax for type uuid: "…"` | Tenant IDs must be UUIDs. If the value is empty, a row-level security setting is missing; see [What fails closed](/how-to/multi-tenancy-rls#what-fails-closed). |
| `hybridSearch: 1 of 3 search legs failed (…)` | One leg's SQL failed, which fails the whole search. The text in parentheses names the leg and the database error. |

Messages from saved pipelines and stores:

| Message | Cause and fix |
| --- | --- |
| `No reranker named "…" is registered. Registered: …` | This process doesn't have that registration. Import your [shared registry](/how-to/saved-pipelines#_1-share-one-registry) in it. |
| `Invalid pipeline config: search.reranker.options.model: …` | The text names each JSON path and problem. See [the config reference](/reference/pipeline-configs). |
| `No active config "…" for tenant …` | `save()` creates an inactive version. Call `activate()`, and check the tenant and name. With row-level security, the connection must also have the tenant set. |
| `Store "…": is still loading` | Fill the store, then call [`finalize()`](/how-to/multiple-embedding-models#_4-finalize). To test it earlier, load a version by number. |
| `Store "…": does not exist` | The config names a store that was never created or adopted in this database. |
| `Store "…": table is empty; load documents first or pass allowEmpty` | An IVFFlat index built on an empty table finds poor matches. Load documents before `finalize()`. |
| `Store "…": cannot change …; create a new store` | The setting affects stored vectors or text. See [Change a store's settings](/how-to/multiple-embedding-models#change-a-store-s-settings). |

For every error class, see [Errors](/reference/errors).

## Related

- [Monitor searches](/how-to/observability)
- [Tune search relevance](/how-to/tune-relevance)
- [Measure and tune search quality](/tutorials/measure-search-quality)
- [Production checklist](/how-to/production-checklist)

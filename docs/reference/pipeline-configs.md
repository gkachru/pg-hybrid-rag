# Pipeline configs

This page describes saved pipeline configs: the config JSON, `PipelineConfigStore`, the provider registry and `PipelineFactory`. A config belongs to one tenant and names one [store](/reference/stores). For a walkthrough, see [Save pipeline configs](/how-to/saved-pipelines).

Configs need migrations 025 and 026 (see [Migrations](/reference/migrations)).

## Config JSON

`schemaVersion`, `store`, `index.chunker` and `search.defaults.vectorMinScore` are required.

```json
{
  "schemaVersion": 1,
  "store": "bge_m3",
  "database": {
    "fts": { "type": "tsvector" },
    "ivfflatProbes": 10,
    "ivfflatIterativeScan": "off",
    "ivfflatMaxProbes": 40
  },
  "index": {
    "chunker": { "type": "built-in", "options": { "tokenLimit": 512, "overlap": 75 } },
    "attributeLimits": { "maxAttributes": 50 }
  },
  "search": {
    "reranker": {
      "type": "cohere-compatible",
      "connection": "gpu-1",
      "options": { "model": "BAAI/bge-reranker-v2-m3" }
    },
    "stopWords": true,
    "synonyms": true,
    "filterLimits": { "maxConditions": 32 },
    "defaults": { "vectorMinScore": 0.4, "topK": 5, "rerank": true, "rerankCandidates": 30 }
  }
}
```

| Field | Type | Required | Description |
|---|---|---|---|
| `schemaVersion` | `1` | Yes | |
| `store` | `string` | Yes | Store name, matching `^[a-z][a-z0-9_]{0,29}$`. |
| `database.fts` | `ProviderRef` | No | FTS strategy. Default: `TsvectorFts`. |
| `database.ivfflatProbes`, `ivfflatIterativeScan`, `ivfflatMaxProbes` | | No | Passed to [`PostgresRagDatabase`](/reference/postgres-rag-database). Both probe settings are at most `32768`, the pgvector limit. With `relaxed_order` and no `ivfflatMaxProbes`, `ivfflatProbes` is at most `8192`, because the maximum defaults to four times that value. |
| `index.chunker` | `ProviderRef` | Yes | Chunker used by `indexText`. |
| `index.attributeLimits` | `Partial<AttributeLimits>` | No | Positive integers. Defaults: `maxAttributes` 50, `maxValuesPerAttribute` 20, `maxStringLength` 256. |
| `search.reranker`, `filterModel`, `languageDetector`, `queryTranslator` | `ProviderRef` | No | Search providers. |
| `search.stopWords`, `search.synonyms` | `boolean` | No | Default `true`. |
| `search.filterTimeoutMs`, `languageDetectionTimeoutMs`, `queryTranslationTimeoutMs` | `number` | No | As on [`RagPipeline`](/reference/rag-pipeline). `0` to `2147483647`. |
| `search.filterLimits` | `Partial<FilterLimits>` | No | Positive integers. Defaults: `maxDepth` 5, `maxConditions` 32, `maxListSize` 50, `maxStringLength` 256. See [Filter grammar](/reference/filter-grammar#validation). |
| `search.defaults` | `SearchDefaults` with `vectorMinScore` | Yes | Saved search options. |

The embedder, normalizer and segmenter are not part of a config. They belong to the store.

A `ProviderRef` is `{ type: string; connection?: string; options?: Record<string, unknown> }`.

`search.defaults` accepts every `RagSearchOptions` field except `normalizer`, `sourceIds` and `filter`, which must be passed on each call.

| Saved option | Accepted values |
|---|---|
| `topK`, `candidateMultiplier`, `rerankCandidates` | Positive integer |
| `vectorMinScore` | -1 to 1 |
| `keywordMinScore`, `minRelevance`, `rerankerMinRelativeScore` | 0 to 1 |
| `vectorWeight`, `keywordWeight`, `ftsWeight`, `rrfK` | 0 or more |
| `rerankerMinAbsoluteScore` | Finite number |
| `fusion` | `"rrf"`, `"linear"` |
| `fusionNormalizer` | `"minmax"`, `"l2"` |
| `rerank`, `autoFilter`, `autoFilterRetryOnEmpty` | Boolean |
| `language` | Non-empty string without a comma |
| `languages`, `sourceTypes` | Array of non-empty strings without commas |
| `fallbackLanguages` | Array of language codes, not `"auto"` |
| `minMatch`, `fallbackMinMatch` | `{ vector?, keyword?, reranker? }`, finite numbers |

## Built-in provider types

| Kind | Type | Options (required in bold) | Needs a connection |
|---|---|---|---|
| `embedder` | `openai-compatible` | **`model`**, **`queryPrefix`**, **`documentPrefix`** (both may be `""`), `batchSize`, `concurrency`, `timeoutMs`, `maxRetries`, `retryBaseDelayMs` | Yes |
| `chunker` | `built-in` | `chunkSize` or `tokenLimit` (not both), `overlap` | No |
| `reranker` | `cohere-compatible` | **`model`**, `timeoutMs`, `maxRetries`, `retryBaseDelayMs` | Yes |
| `reranker` | `tei` | `batchSize`, `timeoutMs`, `maxRetries`, `retryBaseDelayMs` | Yes |
| `normalizer` | `language` | `foldAlefMaqsura`, `foldTaaMarbuta` | No |
| `segmenter` | `intl` | **`languages`** (`string[]`) | No |
| `fts` | `tsvector` | none | No |
| `fts` | `bm25` | none | No |
| `filterModel` | `openai-compatible` | **`model`**, `maxTokens`, `systemPrompt`, `briefing` (`{ maxKeys?, maxValuesPerKey? }`), `timeoutMs`, `maxRetries`, `retryBaseDelayMs` | Yes |
| `queryTranslator` | `openai-compatible` | **`model`**, `maxTokens`, `systemPrompt` | Yes |
| `languageDetector` | none built in | Register `eld` with `eldDefinition(eld)`: **`languages`** (non-empty `string[]`) | No |

Built-in providers reject `apiKey` and `baseUrl` in `options`; put them on a connection. They also reject unknown options.

When the store has a segmenter, the built-in chunker works in token-limit mode (`tokenLimit` default 512) and `chunkSize` is not allowed.

## ProviderRegistry

`createDefaultRegistry()` returns a registry holding the built-in types. `new ProviderRegistry()` is empty.

<!-- no-check -->
```ts
register(kind: ProviderKind, type: string, definition: ProviderDefinition): void
get(kind: ProviderKind, type: string): ProviderDefinition
dataOptionsChanged(kind: ProviderKind, a: ProviderRef, b: ProviderRef): string[]
```

`ProviderKind` is `embedder`, `chunker`, `reranker`, `normalizer`, `segmenter`, `fts`, `filterModel`, `languageDetector` or `queryTranslator`. `register` throws if the kind already has that type. `get` throws [`UnknownProviderError`](/reference/errors#unknownprovidererror).

A `ProviderDefinition` has:

| Member | Description |
|---|---|
| `parse(options)` | Validates options and returns them. Throws an `Error` naming the bad option. |
| `create(options, ctx)` | Returns the provider, or a promise of it. `ctx` is `{ connection?, segmenter?, logger? }`. |
| `dataOptions` | Options that affect stored data. When omitted, all of them do. |
| `requiresConnection` | `true` when a ref must name a connection. |

```ts
import { createDefaultRegistry, eldDefinition } from "pg-hybrid-rag";
import type { EldLike } from "pg-hybrid-rag";

declare const eld: EldLike;

const registry = createDefaultRegistry();
registry.register("languageDetector", "eld", eldDefinition(eld));
```

## PipelineConfigStore

Stores versions in `rag_pipeline_configs`.

<!-- no-check -->
```ts
new PipelineConfigStore({
  txProvider: TransactionProvider | ((tenantId: string) => TransactionProvider),
  registry: ProviderRegistry,
  manageTransaction?: boolean, // default true
})

save(tenantId: string, name: string, config: unknown): Promise<number>
activate(tenantId: string, name: string, version: number): Promise<void>
get(tenantId: string, name: string, version?: number): Promise<PipelineConfigVersion | null>
list(tenantId: string): Promise<PipelineConfigVersion[]>
```

With RLS, pass a `txProvider` function whose connections set `app.current_tenant_id`.

- `save` validates the config and inserts the next version number, inactive. Versions are not edited.
- `activate` makes one version of a `(tenant, name)` active and deactivates the previous one. Activate an older version to roll back.
- `get` returns the given version, or the active one; `null` when there is none.
- `list` returns every version of every config of the tenant, ordered by name and version.

`save` and `activate` run in a transaction holding `pg_advisory_xact_lock` on `pg-hybrid-rag:config:<tenantId>:<name>`. With `manageTransaction: false`, your provider's transaction holds the lock.

A `PipelineConfigVersion` is `{ tenantId, name, version, config, active, createdAt }`.

### What save() enforces

No model is called. All validation problems, including every bad option of every provider, are collected into one [`ConfigValidationError`](/reference/errors#configvalidationerror), each with a JSON path such as `search.reranker.options.model`.

- Required fields are present, and no object has an unknown key.
- Values have the types and ranges above.
- Every provider type is registered, its options parse, and a connection is named when the type requires one. Connection names are not resolved.
- `rerank: true` needs `search.reranker`; `autoFilter: true` needs `search.filterModel`; `language: "auto"` needs `search.languageDetector`.
- `fallbackLanguages` needs `minMatch` and cannot be combined with `languages`.
- Saved fallback settings must satisfy the [language fallback](/reference/rag-pipeline#language-fallback) rules of `search()`.

Then the store must exist (else [`StoreError`](/reference/errors#storeerror)), and a store with a segmenter rejects `index.chunker.options.chunkSize` on the `built-in` chunker.

### What activate() checks

| Condition | Error |
|---|---|
| The version does not exist | `ConfigNotFoundError` |
| The store does not exist, or is still `loading` | `StoreError` |
| `database.fts.type` is `bm25` and the database has no BM25 indexes | `StoreError` |

## PipelineFactory

Builds the indexer and search pipeline a saved config describes.

<!-- no-check -->
```ts
new PipelineFactory(config: PipelineFactoryConfig)

load(tenantId: string, name: string, options?: { version?: number }): Promise<LoadedPipeline>
invalidate(tenantId?: string, name?: string): void
```

| `PipelineFactoryConfig` field | Default | Description |
|---|---|---|
| `registry` | required | Provider registry. |
| `txProvider` | required | A provider, or `(tenantId) => provider` (needed with RLS). |
| `connections` | none | `Record<string, { baseUrl, apiKey? }>`, or `(name) => Connection \| Promise<Connection>`. |
| `manageTransaction` | `true` | `false` when the provider already opens a transaction. |
| `cacheTtlMs` | `30000` | Lifetime of the cached active version and store rows. |
| `logger`, `tracer` | none | Passed to the pipeline; `logger` also to the indexer and providers. |
| `stopWords`, `synonyms` | built-in cached loaders | Replace the per-tenant loaders. Ignored when the config turns them off. |

```ts
import { createDefaultRegistry, PipelineFactory } from "pg-hybrid-rag";

const factory = new PipelineFactory({
  registry: createDefaultRegistry(),
  connections: { "gpu-1": { baseUrl: "http://localhost:7997" } },
  txProvider,
});

const { indexer, pipeline, db, version, store } = await factory.load(tenantId, "help-center");
await indexer.indexText("article", "3f2b8c1e-5d4a-4b7e-9c2f-1a6d8e0b4c71", "Reset your password.", {
  language: "en",
});
const results = await pipeline.search("reset password", { language: "en" });
```

`load` returns `{ indexer, pipeline, db, version, store }`. Without `options.version` it uses the active version, and the store must be `ready`. With `options.version` it loads that version whether or not it is active, and its store may still be `loading`.

The factory takes the embedder, normalizer, segmenter, table and dimensions from the store, and the CJK setting from the database. An async normalizer is not applied to stop words, and a warning is logged.

| `load` error | When |
|---|---|
| `ConfigNotFoundError` | No active version, or no such version |
| `StoreError` | The store does not exist, or is `loading` and no version was given |
| `ConfigValidationError` | A connection is unknown or cannot be resolved, or the saved `schemaVersion` is not `1` |
| `UnknownProviderError` | A ref names a type this registry does not have |

### Caching and invalidate()

| Cached | Kept for |
|---|---|
| Active version, store row and database features | `cacheTtlMs` |
| Versions loaded by number | Until `invalidate` |
| Loaded pipelines, by tenant, name and version | Until `invalidate`, or until a re-read store row differs. A newly active version also drops the previously active one's pipeline. |
| Provider instances, shared across tenants | Until `invalidate()` with no arguments |

A failed load is not cached. Call `load` again for each request or job: a newly activated version is picked up by the first `load` after the cached entry expires, and an object you already hold does not change.

`invalidate(tenantId, name)` drops one config, `invalidate(tenantId)` one tenant's, and `invalidate()` everything. Every form also re-reads store rows. Only `invalidate()` rebuilds providers, so use it after changing a connection's address or key.

## Saved defaults and call options

The factory passes `search.defaults` to `RagPipeline` as [`searchDefaults`](/reference/rag-pipeline#searchdefaults). A call's own options win, and an option that is `undefined` keeps the saved value. Two options also remove saved ones:

| Call passes | Saved options removed for that call |
|---|---|
| `languages` | `language`, `languages`, `fallbackLanguages`, `minMatch`, `fallbackMinMatch` |
| `fallbackLanguages` | `languages` |
| `language` only | None: it replaces the saved `language`, and saved fallback or `languages` settings stay |

Because `languages` removes the saved `language`, pass `language` too when `languages` has more than one entry.

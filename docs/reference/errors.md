# Errors

This page lists every error class exported from `pg-hybrid-rag`: where it is defined, what throws it, its fields, and whether a retry can help. It ends with the plain `Error` and `AggregateError` cases the library throws.

```ts
import {
  AttributeFiltersUnsupportedError,
  AttributeValidationError,
  CapabilityUnsupportedError,
  ConfigNotFoundError,
  ConfigValidationError,
  EmbeddingApiError,
  EmbeddingResponseError,
  FilterModelApiError,
  FilterModelResponseError,
  FilterValidationError,
  InvalidCursorError,
  ReferenceNotFoundError,
  RerankerApiError,
  RerankerResponseError,
  RetentionIncompleteError,
  StoreError,
  UnknownProviderError,
} from "pg-hybrid-rag";
```

All classes extend `Error` and set `name` to the class name, so `instanceof` and `err.name` both work.

| Class | Thrown by | Extra fields | Retry helps |
|-------|-----------|--------------|-------------|
| [`AttributeFiltersUnsupportedError`](#attributefiltersunsupportederror) | `RagPipeline`, `PostgresRagDatabase` | none | No |
| [`AttributeValidationError`](#attributevalidationerror) | `RagIndexer.index`, `normalizeAttributes` | `issues: string[]` | No |
| [`CapabilityUnsupportedError`](#capabilityunsupportederror) | `RagPipeline`, `RagIndexer`, `RagExporter` | none | No |
| [`ReferenceNotFoundError`](#referencenotfounderror) | `similarTo`, `findNearDuplicates` | none | No |
| [`InvalidCursorError`](#invalidcursorerror) | `RagExporter.exportVectors` | none | No |
| [`RetentionIncompleteError`](#retentionincompleteerror) | `PostgresRagDatabase.deleteOlderThan` (and `RagIndexer.deleteOlderThan`) | `deleted: number`, `cause` | Yes, once the cause is fixed |
| [`FilterValidationError`](#filtervalidationerror) | `RagPipeline.search`, `searchByVector`, `similarTo`, `findNearDuplicates`, `assertValidFilter` | `errors: string[]` | No |
| [`EmbeddingApiError`](#embeddingapierror) | `OpenAiCompatibleEmbedder` | `status: number` | For 429 and 5xx |
| [`EmbeddingResponseError`](#embeddingresponseerror) | `OpenAiCompatibleEmbedder` | none | No |
| [`FilterModelApiError`](#filtermodelapierror) | `OpenAiCompatibleFilterModel` | `status: number` | For 429 and 5xx |
| [`FilterModelResponseError`](#filtermodelresponseerror) | `OpenAiCompatibleFilterModel` | none | No |
| [`TranslatorApiError`](#translatorapierror) | `OpenAiCompatibleTranslator` | `status: number` | For 429 and 5xx |
| [`TranslatorResponseError`](#translatorresponseerror) | `OpenAiCompatibleTranslator` | none | No |
| [`ConfigValidationError`](#configvalidationerror) | `PipelineConfigStore.save` and `activate`, `PipelineFactory.load` | `issues` | No |
| [`ConfigNotFoundError`](#confignotfounderror) | `PipelineConfigStore.activate`, `PipelineFactory.load` | none | No |
| [`UnknownProviderError`](#unknownprovidererror) | `ProviderRegistry.get`, `StoreManager`, `PipelineFactory.load` | none | No |
| [`StoreError`](#storeerror) | `StoreManager`, `PipelineConfigStore`, `PipelineFactory` | `store: string` | When a `loading` store becomes `ready` |
| [`RerankerApiError`](#rerankerapierror) | `CohereCompatibleReranker`, `TeiReranker`, `LlamaCppReranker` | `status: number` | For 429 and 5xx |
| [`RerankerResponseError`](#rerankerresponseerror) | `CohereCompatibleReranker`, `TeiReranker`, `LlamaCppReranker` | none | No |

## AttributeFiltersUnsupportedError

Module: `src/errors.ts`.

Thrown when an attribute filter is requested but the configured database or FTS strategy cannot apply it in every search leg. The library fails closed instead of returning rows the filter would have excluded.

Thrown by:

- `RagPipeline.search` / `searchWithDiagnostics`, before any embedding or database work, when `filter` is set or `autoFilter: true`, and `RagDatabase.supportsAttributeFilters` is not `true`. Default message: `Attribute filters are not supported by the configured database/FTS strategy`.
- `RagPipeline.searchByVector` / `similarTo` / `findNearDuplicates`, before any database work, when `filter` is set and `RagDatabase.supportsVectorAttributeFilters` is not `true`. The message says to set `supportsVectorAttributeFilters = true` once `vectorSearch` applies `VectorSearchParams.attributeFilter`.
- `PostgresRagDatabase.hybridSearch`, when `params.attributeFilter` is set and the configured `FtsStrategy` does not set `supportsAttributeFilters: true`. The message says to set `supportsAttributeFilters = true` once the strategy applies `FtsContext.attributeFilter`.

Fields: `message`, `name`. The constructor takes an optional message.

Retry: no. Fix the configuration: use an adapter and FTS strategy that support filters (`PostgresRagDatabase` with `TsvectorFts` or `Bm25Fts` both do), or implement filtering in your custom one.

## AttributeValidationError

Module: `src/metadata/attributes.ts`.

Thrown by `normalizeAttributes`, and therefore by `RagIndexer.index` when `options.attributes` is invalid. `RagIndexer` validates attributes before calling the embedder, so no embedding cost is incurred and no rows change.

| Field | Type | Description |
|-------|------|-------------|
| `issues` | `string[]` | Every problem found, for example `attribute[0]: multi is only valid with enum` or `global.price: decimal value must be a decimal string`. |

`message` is `Invalid attributes: ` followed by the issues joined with `; `.

Retry: no. Correct the input. Rules are in [Filter grammar: Attributes](/reference/filter-grammar#attributes).

```ts
import { AttributeValidationError } from "pg-hybrid-rag";

try {
  await indexer.index("article", "7d0f1c2e-5b7a-4c1e-9a53-1f2e3d4c5b6a", chunks, "en", {
    attributes: [{ key: "launch", type: "date", value: "2026-02-30" }],
  });
} catch (err) {
  if (err instanceof AttributeValidationError) console.error(err.issues);
}
```

## FilterValidationError

Module: `src/metadata/filterSchema.ts`.

Thrown by `assertValidFilter`, and by `RagPipeline.search` / `searchWithDiagnostics` when the explicit `filter` option is invalid. `searchByVector`, `similarTo` and `findNearDuplicates` throw it for an invalid `filter` too. The check runs before any embedding or database work.

| Field | Type | Description |
|-------|------|-------------|
| `errors` | `string[]` | Every problem found, each prefixed with its location, for example `$.and[1]: op "gt" is not allowed for type "boolean"`. |

`message` is `Invalid filter: ` followed by the errors joined with `; `.

A filter generated by `autoFilter` never throws this error. An invalid generated filter is dropped, and `SearchDiagnostics.generatedFilterStatus` is `"invalid"` with the messages in `generatedFilterErrors`.

Retry: no. Correct the filter. Rules are in [Filter grammar](/reference/filter-grammar).

## HTTP adapter errors

This applies to `OpenAiCompatibleEmbedder`, `OpenAiCompatibleTranslator` and `OpenAiCompatibleFilterModel`, and to the [rerankers](/reference/rerankers).

- Errors contain no API key, no URL and no `cause`.
- A request that fails without an HTTP status throws `<service> request failed`, with the system error code when there is one, for example `Embedding request failed (ECONNREFUSED)`. The name stays `TypeError` for a network failure.
- An aborted request has the name `AbortError`. The message ends in `(timed out)` when the adapter's own deadline or signal ended it.
- A successful response that is not JSON throws `SyntaxError`: `<service> response is not valid JSON`.
- In `*ApiError` messages, the service's reply has the key redacted and is cut to 4 KB (1 KB for rerankers).

`<service>` is `Embedding`, `Translator`, `Filter model` or `Reranker`.

## EmbeddingApiError

Module: `src/adapters/OpenAiCompatibleEmbedder.ts`.

Thrown by `OpenAiCompatibleEmbedder.embedQuery` and `embedDocuments` when the embeddings endpoint returns a non-2xx HTTP status.

| Field | Type | Description |
|-------|------|-------------|
| `status` | `number` | HTTP status code. |

`message` is `Embedding API error <status>: <response body>`.

Retry: the embedder already retries status 429 and 5xx up to `maxRetries` times (default 2) with exponential backoff, then throws. Other statuses (for example 400, 401, 404) are thrown on the first attempt. See [Embedder](/reference/embedder).

## EmbeddingResponseError

Module: `src/adapters/OpenAiCompatibleEmbedder.ts`.

Thrown when the endpoint returns a successful status but a body the embedder cannot use. Messages (after the `Embedding API response error: ` prefix):

- `` response is missing a `data` array ``
- `expected <n> embedding(s) but received <m>`
- `` an entry's `embedding` is not an array of finite numbers ``
- `` response `index` values are not a 0..n-1 permutation ``
- `response mixes indexed and non-indexed entries`

Fields: `message`, `name`.

Retry: no, and the embedder does not retry it. It indicates a misconfigured endpoint or a server that speaks a different protocol.

## FilterModelApiError

Module: `src/adapters/OpenAiCompatibleFilterModel.ts`.

Thrown by `OpenAiCompatibleFilterModel.generateFilter` when the chat completions endpoint returns a non-2xx HTTP status.

| Field | Type | Description |
|-------|------|-------------|
| `status` | `number` | HTTP status code. |

`message` is `Filter model API error <status>: <response body>`.

Retry: the filter model retries status 429 and 5xx up to `maxRetries` times (default 1), unless the caller's abort signal has fired. Inside `RagPipeline`, this error does not fail the search: the generated filter is dropped, a warning is logged, and `generatedFilterStatus` is `"error"`. See [Metadata catalog](/reference/metadata-catalog).

## FilterModelResponseError

Module: `src/adapters/OpenAiCompatibleFilterModel.ts`.

Thrown when the endpoint returns a successful status but the body is not the expected `{ "filter": ... }` JSON. Messages (after the `Filter model response error: ` prefix):

- `` response is missing `choices[0].message.content` ``
- `message content is not valid JSON`
- `` message content has no `filter` field ``

Fields: `message`, `name`.

Retry: no, and the filter model does not retry it. Inside `RagPipeline` it is handled like `FilterModelApiError`: the search continues without a generated filter.

## TranslatorApiError

Module: `src/adapters/OpenAiCompatibleTranslator.ts`.

Thrown by `OpenAiCompatibleTranslator.translate` when the endpoint returns a non-2xx HTTP status, held in `status`. `message` is `Translator API error <status>: <response body>`. The translator makes one attempt. Inside `RagPipeline` this error does not fail the search: the step uses the original query.

## TranslatorResponseError

Module: `src/adapters/OpenAiCompatibleTranslator.ts`.

Thrown when a successful response has no text in `choices[0].message.content`. Inside `RagPipeline` it is handled like `TranslatorApiError`.

## CapabilityUnsupportedError

Module: `src/errors.ts`.

Thrown when the configured `RagDatabase` does not implement an optional member the call needs: `vectorSearch` (`searchByVector`, `similarTo`, `findNearDuplicates`), `deleteOlderThan` (`RagIndexer.deleteOlderThan`) or `exportVectors` (`RagExporter`). The constructor takes the capability name; the message is `RagDatabase does not support <capability>`. Retry: no. Use an adapter that implements the member, such as `PostgresRagDatabase`.

## ReferenceNotFoundError

Module: `src/errors.ts`.

Thrown when the source (or the explicit chunk) named by a `SourceReference` has no rows for the tenant. `PostgresRagDatabase` also throws it, without a query, when `sourceId` is not a UUID (the `source_id` column is `uuid`, so no such row can exist). Constructor: `(sourceType, sourceId, chunkIndex?)`; the message is `Reference not found: <sourceType>/<sourceId>` with `#<chunkIndex>` appended when a chunk was given. Retry: no, unless the source is indexed in between.

## InvalidCursorError

Module: `src/errors.ts`.

Thrown when an export cursor is malformed or was issued for a different export window (different `sourceTypes`, `createdAfter` or `createdBefore`). Malformed includes a token over 2048 characters and a keyset position that is not a UTC microsecond timestamp plus a UUID, so a tampered cursor fails here rather than as a database cast error. The message is `Invalid export cursor: <reason>`. Retry: no. Restart the export without a cursor.

## RetentionIncompleteError

Module: `src/errors.ts`.

Thrown by `PostgresRagDatabase.deleteOlderThan` when a batch fails after earlier batches already committed. `deleted` is the number of rows those batches removed and `cause` is the original error. When the first batch fails, nothing was deleted and the original error is thrown as-is. Retry: yes, once the cause is fixed; the delete is idempotent and continues with the rows that remain.

## ConfigValidationError

Module: `src/errors.ts`. A [pipeline config](/reference/pipeline-configs) is invalid. `issues` is `Array<{ path: string; message: string }>`, listing every problem; `message` is `Invalid pipeline config: <path>: <message>; ...`. `save`, `activate` and `PipelineFactory.load` throw it. `load` also throws it for an unknown or unresolvable connection, or one whose `baseUrl` or `apiKey` is not accepted.

## ConfigNotFoundError

Module: `src/errors.ts`. Message: `No active config "<name>" for tenant <tenantId>`, or `No version <n> of config "<name>" for tenant <tenantId>`.

## UnknownProviderError

Module: `src/errors.ts`. No provider of that kind and type is registered. The message lists the registered types: `No <kind> named "<type>" is registered. Registered: a, b` (`none` when empty). `PipelineConfigStore.save` reports it as a `ConfigValidationError` issue instead.

## StoreError

Module: `src/errors.ts`. A [store](/reference/stores) is missing, still loading, mismatched or invalid, or the current role cannot change it (`the current role does not own table <table>`, `the current role cannot write rag_stores`). `finalize` also throws it when the index build needs more memory than it allows by itself; see [`finalize()`](/reference/stores#finalize). The store name is in `store`; the message is `Store "<store>": <reason>`.

## RerankerApiError

Module: `src/adapters/rerankHttp.ts`. A [reranker](/reference/rerankers) got a non-OK HTTP status, held in `status`. Statuses 429 and 5xx are retried up to `maxRetries` times first; timeouts are not retried. Message: `Reranker API error <status>: <response body>`.

## RerankerResponseError

Module: `src/adapters/rerankHttp.ts`. A successful response does not have the expected shape, or is over 10 MB. Not retried. Message: `Reranker API response error: <reason>`.

## Other errors

These are thrown as plain `Error` (or `AggregateError`), so match them by message or by where they occur.

| Thrown by | When | Message starts with |
|-----------|------|---------------------|
| `RagPipeline.search` | Neither `language` nor a single-entry `languages` is set. | `RagPipeline.search requires an explicit query language` |
| `RagPipeline.search` | `autoFilter: true` without both `filterModel` and `metadataCatalog`. | `autoFilter requires both` |
| `RagPipeline.search` | `fallbackLanguages`, `minMatch`, `fallbackMinMatch` or `language: "auto"` is invalid, incomplete or combined with `languages`. | The name of the option |
| `new RagPipeline` | `filterTimeoutMs`, `languageDetectionTimeoutMs` or `queryTranslationTimeoutMs` is negative, non-finite, or above 2147483647. | `<name> must be` |
| `new EldLanguageDetector` | `languages` is empty or holds a code `eld` does not support. | `EldLanguageDetector: languages` |
| `new OpenAiCompatibleTranslator` | `maxTokens` is set and not a positive integer. | `OpenAiCompatibleTranslator: maxTokens must be` |
| `new RagPipeline` | A `filterLimits` value is not a positive integer. | `filterLimits.<name> must be a positive integer` |
| `RagIndexer.index` | The embedder returned a different number of vectors than chunks. | `Embedder returned` |
| `rerank` of `CohereCompatibleReranker`, `TeiReranker` and `LlamaCppReranker` | `apiKey` is not a valid HTTP header value. The message does not include it. | `Reranker apiKey contains characters` |
| `new TeiReranker` | `batchSize` is not a positive integer. | `TeiReranker batchSize must be` |
| `RagIndexer.indexText` | No `chunker` on the config, or a blank `language`. | `RagIndexer.indexText requires` |
| `new PostgresRagDatabase` | A custom `table` without `indexPrefix`, or with an FTS strategy lacking `supportsCustomTable`; a custom `indexPrefix` without a custom `table`. | `indexPrefix is required` / `The configured FTS strategy does not support` / `indexPrefix "<prefix>" needs` |
| `new PostgresRagDatabase`, `new CachingMetadataCatalog`, `new StoreManager` | A table, index prefix or `grantTo` role is not a valid identifier. | `Invalid SQL identifier` |
| `ProviderRegistry.register` | The kind already has that type. | `A <kind> named "<type>" is already registered` |
| `PostgresRagDatabase.hybridSearch` | One or more search legs failed. Thrown as `AggregateError` after all three legs settle; `errors` holds each leg's original error. | `hybridSearch: <n> of 3 search legs failed` |
| `new PostgresRagDatabase` | `ivfflatProbes` is not a positive integer (`0`, negative, a fraction or `NaN`), `ivfflatIterativeScan` is not `"off"` or `"relaxed_order"`, or `ivfflatMaxProbes` is not a positive integer. | `ivfflatProbes must be a positive integer` / `ivfflatIterativeScan must be` / `ivfflatMaxProbes must be` |
| `buildFilters` | A `sourceTypes`, `sourceIds` or `languages` value contains a comma. Each search leg calls `buildFilters` inside its own connection callback, so through `RagPipeline.search` or `PostgresRagDatabase.hybridSearch` this error arrives wrapped in the `AggregateError` above (one entry per failing leg). | `sourceTypes filter values must not contain a comma` (or `sourceIds`, `languages`) |
| `new Chunker` | `tokenLimit` or `chunkSize` is not a positive number. | `Chunker tokenLimit must be` / `Chunker chunkSize must be` |
| `new OpenAiCompatibleEmbedder` | `batchSize` or `concurrency` is not a positive number. | `OpenAiCompatibleEmbedder batchSize must be` / `... concurrency must be` |
| `new OpenAiCompatibleFilterModel` | `maxTokens` is set and not a positive integer. | `OpenAiCompatibleFilterModel: maxTokens must be` |
| `CachingMetadataCatalog.register` | A registry key is invalid. | `Invalid registry keys:` |
| `ragMigrate` | The SQL directory (`sqlDir`, or the package's own `sql/` directory when `sqlDir` is omitted) does not exist. Version 0.2.5 and earlier can't locate the directory when installed as a package; pass `sqlDir` on those versions (see [Migrations](/reference/migrations#sql-directory)). | `ragMigrate: SQL directory not found at <path>` |
| `serializeAttributes` | A decimal entry's `v` is not a decimal string. | `decimal entry` |
| `RagPipeline.searchByVector` / `similarTo` / `findNearDuplicates` | `vector` is empty or not an array. | `vector must be a non-empty array of numbers` |
| `RagPipeline.searchByVector` / `similarTo` / `findNearDuplicates` | `vector` holds a non-finite number. | `vector must contain only finite numbers` |
| `RagPipeline.searchByVector` / `similarTo` / `findNearDuplicates` | `topK` is not an integer from 1 to 1000. | `topK must be an integer between 1 and 1000` |
| `RagPipeline.searchByVector` / `similarTo` / `findNearDuplicates` | `vectorMinScore` is not a finite number from -1 to 1. | `vectorMinScore must be a number between -1 and 1` |
| `RagPipeline.similarTo` | `excludeSelf` is not `true`, `false`, `"source"` or `"chunk"`. | `excludeSelf must be true, false, "source" or "chunk"` |
| `RagPipeline.findNearDuplicates` | `threshold` is missing or not a number from 0 to 1. | `threshold is required and must be a number between 0 and 1` |
| `RagPipeline.findNearDuplicates` | `limit` is not a positive integer. | `limit must be a positive integer` |
| `RagExporter.exportVectors` | `createdBefore` is missing or not a valid `Date`. | `createdBefore is required and must be a valid Date` |
| `RagExporter.exportVectors` | `createdAfter` is not a valid `Date`, or is not earlier than `createdBefore`. | `createdAfter must be a valid Date` / `createdAfter must be earlier than createdBefore` |
| `RagExporter.exportVectors` | `pageSize` is not an integer from 1 to 10000. | `pageSize must be an integer between 1 and 10000` |
| `RagIndexer.index` | `options.embeddings` has the wrong count, an empty or non-array vector, a ragged vector, or a non-finite value. | `embeddings has <n> entries for <m> chunks` / `embeddings[<i>] must be a non-empty array of numbers` / `embeddings[<i>] has <n> dimensions, expected <d>` / `embeddings[<i>] must contain only finite numbers` |
| `RagIndexer.deleteOlderThan` | `sourceTypes` is empty, `olderThan` is not a valid `Date`, or `batchSize` is out of range. | `sourceTypes must be a non-empty array` / `olderThan must be a valid Date` / `batchSize must be an integer between 1 and 50000` |
| `PostgresRagDatabase.deleteOlderThan` | `batchSize` is not a positive integer, or a `sourceTypes` value contains a comma. | `batchSize must be a positive integer` / `sourceTypes values must not contain a comma` |
| `new PostgresRagDatabase` | `embeddingDimensions` is set and is not a positive integer. | `embeddingDimensions must be a positive integer` |
| `PostgresRagDatabase` search, `vectorSearch` and insert | `embeddingDimensions` is set and a vector has another length. Thrown before any SQL runs. | `Embedding dimension mismatch: expected <n>, got <m>` |
| `PostgresRagDatabase.vectorSearch` | Params hold both or neither of `embeddingStr` and `reference`. | `vectorSearch requires exactly one of embeddingStr or reference` |

Without `embeddingDimensions`, a dimension mismatch on insert or search is not caught by the library and fails in the database. Other database driver errors (for example a missing extension or an RLS violation) propagate unchanged from your `SqlClient`.

## Related

- [Filter grammar](/reference/filter-grammar)
- [Embedder](/reference/embedder)
- [Metadata catalog](/reference/metadata-catalog)

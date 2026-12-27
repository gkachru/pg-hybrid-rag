# RagIndexer

`RagIndexer` writes chunks for one tenant: it embeds them, computes the normalized text used by the lexical legs, attaches typed attributes, and replaces the source's existing chunks in one transaction. This page covers the constructor, `index()`, `indexText()`, `deleteSource()` and `deleteOlderThan()`.

```ts
import { Chunker, PostgresRagDatabase, RagIndexer } from "pg-hybrid-rag";

const indexer = new RagIndexer({
  tenantId,
  db: new PostgresRagDatabase(txProvider),
  embedder,
});

const chunks = new Chunker({ tokenLimit: 512 }).chunk(text, { language: "en" });
const count = await indexer.index("article", "3f2b8c1e-5d4a-4b7e-9c2f-1a6d8e0b4c71", chunks, "en", {
  attributes: [{ ns: "cms", key: "category", type: "string", value: "billing" }],
});
```

## Constructor

<!-- no-check -->
```ts
new RagIndexer(config: RagIndexerConfig)
```

### RagIndexerConfig

| Field | Type | Default | Description |
|---|---|---|---|
| `tenantId` | `string` | required | Tenant that owns the written rows. With `PostgresRagDatabase` it must be a UUID string (the `tenant_id` column is `UUID`). |
| `db` | `RagDatabase` | required | Stores and deletes chunks. Usually a [`PostgresRagDatabase`](/reference/postgres-rag-database). |
| `embedder` | `EmbeddingProvider` | required | Embeds chunk content with `embedDocuments()`. |
| `normalizer` | `Normalizer` | none | Lexical normalizer applied to each chunk's content to build `content_normalized`. Use the same normalizer on `RagPipeline`. |
| `segmenter` | `Segmenter` | none | Word segmenter applied after the normalizer to build `content_normalized`. Use the same instance on `RagPipeline` and `PostgresRagDatabase`. |
| `logger` | `RagLogger` | no-op | Receives one `info` call per successful `index()`. |
| `attributeLimits` | `Partial<AttributeLimits>` | `DEFAULT_ATTRIBUTE_LIMITS` | Overrides for the per-article attribute limits. Defaults: `maxAttributes` 50, `maxValuesPerAttribute` 20, `maxStringLength` 256. See [Filter grammar](/reference/filter-grammar). |
| `chunker` | `TextChunker` | none | Splits text for `indexText()`. See [`TextChunker`](/reference/interfaces#textchunker). |

The constructor does not validate its input.

## Methods

### index()

<!-- no-check -->
```ts
index(
  sourceType: string,
  sourceId: string,
  chunks: Chunk[],
  language?: string, // default "en"
  options?: { attributes?: AttributeInput[]; embeddings?: number[][] },
): Promise<number>
```

Replaces every stored chunk of `(sourceType, sourceId)` for the indexer's tenant with `chunks`.

| Parameter | Type | Description |
|---|---|---|
| `sourceType` | `string` | Source category, stored in `source_type` (for example `"article"`, `"faq"`). With `PostgresRagDatabase` it is a `VARCHAR(50)`, so at most 50 characters. |
| `sourceId` | `string` | Source identifier, stored in `source_id`. With `PostgresRagDatabase` it must be a UUID string (the column is `UUID`); other values fail with `invalid input syntax for type uuid`. |
| `chunks` | `Chunk[]` | Chunks to store, usually from [`Chunker`](/reference/chunker). |
| `language` | `string` | Fallback language for chunks whose `metadata.language` is not set. Default `"en"`. |
| `options.attributes` | `AttributeInput[]` | Typed attributes for the whole article. The same attributes are stored on every chunk row. Default `[]`. |
| `options.embeddings` | `number[][]` | Precomputed vectors, one per chunk in chunk order. When set, the embedder is not called. Default: embed `chunks` with the configured `embedder`. |

Returns the number of chunks written (`chunks.length`).

Steps, in order:

0. If `options.embeddings` is set, validate it before any database or embedder call: exactly one vector per chunk, every vector non-empty, all of the same length, all values finite numbers. An empty `chunks` array accepts only an empty `embeddings` array.
1. If `chunks` is empty, the source now has no content: call `db.deleteBySource()` to delete its existing chunks, log `info` (`Documents indexed`, with `chunks: 0`) and return `0`. Nothing is embedded, and `options.attributes` is not validated.
2. Validate and normalize `options.attributes` against `attributeLimits`, before any embedding.
3. Embed all chunk contents with one `embedder.embedDocuments()` call (the embedder does its own batching). Skipped when `options.embeddings` is set; those vectors are used as given.
4. Check that the embedder returned exactly one vector per chunk.
5. Build one row per chunk:
   - `content`: the chunk content as given, used for display and the vector leg.
   - `content_normalized`: `normalizer.normalize(content, lang)`, then `segmenter.segment(..., lang)`, each only when configured. Without either it equals `content`.
   - `language`: `chunk.metadata.language`, else the `language` argument. The tsvector trigger stems each row with this language.
   - `chunk_index`: `String(chunk.index)`.
   - `metadata`: `JSON.stringify(chunk.metadata)`.
   - `attributes`: the serialized attributes from step 2.
6. Call `db.replaceSource()`, which deletes the source's old rows and inserts the new ones in one transaction.
7. Log `info` with `tenantId`, `sourceType`, `sourceId` and `chunks`.

#### Errors

| Condition | Error |
|---|---|
| An attribute is invalid or over a limit | `AttributeValidationError`, before any embedding (see [Errors](/reference/errors#attributevalidationerror)) |
| `options.embeddings` has the wrong count, an empty or ragged vector, or a non-finite value | `Error` (for example `embeddings has 1 entries for 2 chunks`), before any database or embedder call |
| The embedder rejects | The embedder's error. Nothing is written. |
| The embedder returns a different number of vectors than chunks | `Error`: `Embedder returned <n> embeddings for <m> chunks`. Nothing is written. |
| `db.replaceSource()` rejects | The database error. With `PostgresRagDatabase` the transaction is rolled back, so the old chunks remain. |

With `PostgresRagDatabase`, a vector whose length differs from `embeddingDimensions` (when set) is rejected before any SQL runs. Without that option, a wrong length fails in pgvector.

```ts
// Reuse vectors computed elsewhere instead of calling the embedder.
await indexer.index("faq", "9a1c7e52-3b84-4d6f-8e21-5f0b7c3d9a64", chunks, "en", {
  embeddings: chunks.map(() => new Array<number>(1024).fill(0.01)),
});
```

### indexText()

<!-- no-check -->
```ts
indexText(
  sourceType: string,
  sourceId: string,
  text: string,
  options: { language: string; metadata?: Record<string, string>; attributes?: AttributeInput[] },
): Promise<number>
```

Chunks `text` with the configured `chunker`, then calls `index()`, replacing the source's chunks. Returns the number of chunks; text that yields none deletes the source. `language` is required and replaces any `metadata.language`; `metadata` is passed to the chunker with it.

Throws `Error` when no `chunker` is configured or `language` is blank. Other errors are those of the chunker and `index()`.

### deleteSource()

<!-- no-check -->
```ts
deleteSource(sourceType: string, sourceId: string): Promise<void>
```

Deletes every chunk of `(sourceType, sourceId)` for the indexer's tenant by calling `db.deleteBySource()`. Database errors propagate.

```ts
await indexer.deleteSource("article", "3f2b8c1e-5d4a-4b7e-9c2f-1a6d8e0b4c71");
```

### deleteOlderThan()

<!-- no-check -->
```ts
deleteOlderThan(
  sourceTypes: string[],
  olderThan: Date,
  options?: { batchSize?: number }, // default 5000
): Promise<number>
```

Deletes the indexer's tenant's chunks whose `source_type` is in `sourceTypes` and whose `created_at` is before `olderThan`, in batches, and returns the total number of rows deleted. See [Delete old data with retention](/how-to/retention).

| Parameter | Description |
|---|---|
| `sourceTypes` | Non-empty array. A value containing a comma is rejected. |
| `olderThan` | A valid `Date`. Rows with `created_at < olderThan` are deleted. |
| `options.batchSize` | Rows per batch. An integer from 1 to 50000; default 5000. Out-of-range values throw; they are not clamped. |

| Condition | Error |
|---|---|
| `db.deleteOlderThan` is not implemented | `CapabilityUnsupportedError("deleteOlderThan")` |
| `sourceTypes` is empty, `olderThan` is not a valid `Date`, or `batchSize` is out of range | `Error`, before any database call |
| A `sourceTypes` value contains a comma | `Error`: `sourceTypes values must not contain a comma (got "<value>"); the string_to_array() binding splits on commas.` |
| A batch fails after earlier batches committed | `RetentionIncompleteError`; its `deleted` field holds the rows already deleted. If the first batch fails, the database error propagates. |

Logs one `info` call (`Old documents deleted`) with the total.

## Related

- [Delete old data with retention](/how-to/retention)
- [Chunker](/reference/chunker)
- [PostgresRagDatabase](/reference/postgres-rag-database)
- [Index documents](/how-to/index-documents)
- [Filter by metadata](/how-to/filter-by-metadata)

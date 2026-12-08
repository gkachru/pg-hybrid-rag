# RagExporter

`RagExporter` reads stored chunks and their embeddings for one tenant, a page at a time, so an external system (an analytics job, a clustering run, a warehouse) can consume them without re-embedding. It never writes. This page covers the constructor, `exportVectors()` and the cursor behavior.

```ts
import { PostgresRagDatabase, RagExporter } from "pg-hybrid-rag";

const exporter = new RagExporter({ tenantId, db: new PostgresRagDatabase(txProvider) });

const page = await exporter.exportVectors({
  sourceTypes: ["faq"],
  createdBefore: new Date(Date.now() - 5 * 60_000),
  pageSize: 500,
});
```

## Constructor

<!-- no-check -->
```ts
new RagExporter(config: RagExporterConfig)
```

### RagExporterConfig

| Field | Type | Description |
|---|---|---|
| `tenantId` | `string` | Tenant whose rows are exported. Every statement filters on it. |
| `db` | `RagDatabase` | Database adapter. It must implement the optional `exportVectors()` method; `PostgresRagDatabase` does. |

## exportVectors()

<!-- no-check -->
```ts
exportVectors(options: ExportVectorsOptions): Promise<ExportPage>
```

### ExportVectorsOptions

| Field | Type | Default | Description |
|---|---|---|---|
| `createdBefore` | `Date` | required | Exclusive upper bound on `created_at`. Must be a valid `Date`. |
| `createdAfter` | `Date` | none | Inclusive lower bound on `created_at`. Must be a valid `Date` earlier than `createdBefore`. |
| `sourceTypes` | `string[]` | all | Restrict the export to these source types. Values must not contain a comma. An empty array means all types, the same as omitting it. |
| `pageSize` | `number` | `1000` | Rows per page: an integer from 1 to 10000. |
| `cursor` | `string` | none | The `nextCursor` of the previous page. Omit it for the first page. |

### ExportPage

| Field | Type | Description |
|---|---|---|
| `rows` | `Array<Omit<ExportRow, "createdAtText">>` | Up to `pageSize` rows, ordered by `(created_at, id)`. |
| `nextCursor` | `string \| null` | Pass it as `cursor` to get the next page. `null` on the last page. |

Each row has `id`, `sourceType`, `sourceId` (`string | null`), `chunkIndex` (text), `embedding` (`number[]`), `metadata` (`Record<string, string>`) and `createdAt` (`Date`).

### How paging works

Paging is keyset-based on `(created_at, id)`, not offset-based, so each page costs the same regardless of depth and concurrent writes do not shift rows between pages. The exporter requests `pageSize + 1` rows; the extra row only tells it whether another page exists and is not returned.

`createdAt` is a JavaScript `Date`, which holds milliseconds. PostgreSQL stores microseconds, so several rows can share one `Date` while differing in the database. The cursor therefore carries the database's own text form of the timestamp, a UTC ISO-8601 string with microseconds (`createdAtText`, not part of the returned rows), which keeps pages exact. Do not build cursors yourself.

### Cursors

A cursor is an opaque string tied to the export window that issued it: the `createdAfter`, `createdBefore` and `sourceTypes` values (the order of `sourceTypes` does not matter). Reusing a cursor with different window options throws `InvalidCursorError`. Keep `createdBefore` fixed for the whole walk.

### Errors

| Condition | Error |
|---|---|
| `createdBefore` is missing or not a valid `Date` | `Error` |
| `createdAfter` is not a valid `Date`, or is not earlier than `createdBefore` | `Error` |
| `pageSize` is not an integer from 1 to 10000 | `Error` |
| `db` does not implement `exportVectors()` | `CapabilityUnsupportedError` |
| The cursor is malformed, longer than 2048 characters, of an unsupported version, or from another window. An empty string counts as no cursor | `InvalidCursorError` |
| A `sourceTypes` value contains a comma | `Error` from the SQL builder |
| The database rejects the query | The database error |

See [Errors](/reference/errors) for the error classes, and [Export vectors](/how-to/export-vectors) for a complete walk and a nightly pattern.

## Database requirements

The export query filters on `tenant_id`, optionally `source_type`, and orders by `(created_at, id)`. Migration 023 adds `idx_rag_source_created (tenant_id, source_type, created_at, id)`, which serves an export with `sourceTypes` (one ordered scan per type, merged). Migration 024 adds `idx_rag_tenant_created (tenant_id, created_at, id)`, which serves an export without `sourceTypes`. Embeddings are read only for the rows of the returned page. See [ragMigrate and migrations](/reference/migrations).

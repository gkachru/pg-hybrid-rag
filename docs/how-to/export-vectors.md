# Export stored vectors

This guide shows how to walk all of a tenant's stored embeddings in pages, how to run an incremental nightly export, and what to do when a cursor is rejected. The exporter is read-only; the full API is in [RagExporter](/reference/rag-exporter).

## Before you begin

- Run migrations 023 and 024 so the export query has its indexes (see [Run migrations](/how-to/run-migrations)). Without them the export still works but scans more rows.
- Use a `RagDatabase` that implements `exportVectors()`. `PostgresRagDatabase` does.

## Walk every page

Fix `createdBefore` once and keep it for the whole walk. Each page returns a `nextCursor` until the last one, where it is `null`.

```ts
import { PostgresRagDatabase, RagExporter } from "pg-hybrid-rag";

const exporter = new RagExporter({ tenantId, db: new PostgresRagDatabase(txProvider) });

const createdBefore = new Date();
let cursor: string | undefined;
let exported = 0;

do {
  const page = await exporter.exportVectors({ createdBefore, pageSize: 1000, cursor });
  for (const row of page.rows) {
    // Hand row.embedding, row.metadata and row.id to your downstream system.
    exported += 1;
  }
  cursor = page.nextCursor ?? undefined;
} while (cursor);
console.log(`Exported ${exported} rows`);
```

Rows come back ordered by `(created_at, id)`. The order is stable, so a re-run over the same window produces the same sequence.

## Export one source type

<!-- no-check -->
```ts
await exporter.exportVectors({
  sourceTypes: ["faq"],
  createdBefore,
});
```

Filtering by a single source type is the fastest path, because the index starts with `(tenant_id, source_type)`.

## Run a nightly incremental export

Export only what is new since the last run. Store the previous cutoff, use it as `createdAfter`, and set `createdBefore` a few minutes in the past so rows that are still being written by an in-flight indexing transaction are not skipped. Rows are stamped `created_at` when inserted, so a row committed after your cutoff but stamped before it would otherwise fall into a gap and never be exported.

```ts
import { RagExporter } from "pg-hybrid-rag";

const FIVE_MINUTES_MS = 5 * 60_000;

async function nightlyExport(lastCutoff: Date | undefined): Promise<Date> {
  const exporter = new RagExporter({ tenantId, db });
  const createdBefore = new Date(Date.now() - FIVE_MINUTES_MS);
  let cursor: string | undefined;

  do {
    const page = await exporter.exportVectors({
      createdAfter: lastCutoff,
      createdBefore,
      pageSize: 1000,
      cursor,
    });
    // Write page.rows to your destination here, idempotently keyed by row.id.
    cursor = page.nextCursor ?? undefined;
  } while (cursor);

  // Persist this value only after every page was written. It is the next run's createdAfter.
  return createdBefore;
}
```

`createdAfter` is inclusive and `createdBefore` is exclusive, so consecutive windows neither overlap nor leave a gap, provided indexing transactions finish within the lag. Key the destination by `row.id` anyway, so a retried run is harmless.

Note that a re-indexed source gets new rows with new `created_at` values, so it appears again in the next window. Treat `id` as the identity of a chunk version, not of the source.

## Handle a rejected cursor

A cursor is valid only for the window that produced it. If you change `createdAfter`, `createdBefore` or `sourceTypes` between pages, `exportVectors()` throws `InvalidCursorError`. Start a new walk without a cursor instead of editing the old one.

```ts
import { InvalidCursorError, PostgresRagDatabase, RagExporter } from "pg-hybrid-rag";

const exporter = new RagExporter({ tenantId, db: new PostgresRagDatabase(txProvider) });
const createdBefore = new Date();

try {
  await exporter.exportVectors({ createdBefore, cursor: "stale-token" });
} catch (err) {
  if (err instanceof InvalidCursorError) {
    // Restart from the first page of the intended window.
  } else {
    throw err;
  }
}
```

## Related

- [RagExporter reference](/reference/rag-exporter)
- [Delete old data with retention](/how-to/retention), which pairs with export: export a window, then delete it.

# Delete old data with retention

This guide covers deleting a tenant's chunks by age and source type with `RagIndexer.deleteOlderThan()`, for example to enforce a retention period on news or ticket content.

## Before you begin

- Migrations have run, including 023, which adds the index that serves the age filter. On a large table, build that index first without blocking writes. See [Migrations](/reference/migrations).
- Your `RagDatabase` implements `deleteOlderThan`. `PostgresRagDatabase` does. A database that does not makes the call throw `CapabilityUnsupportedError("deleteOlderThan")`.

## Steps

### 1. Delete by age

```ts
import { PostgresRagDatabase, RagIndexer } from "pg-hybrid-rag";
import type { EmbeddingProvider, TransactionProvider } from "pg-hybrid-rag";

declare const txProvider: TransactionProvider;
declare const embedder: EmbeddingProvider;
declare const tenantId: string;

const indexer = new RagIndexer({
  tenantId,
  db: new PostgresRagDatabase(txProvider),
  embedder,
});

const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000); // 90 days ago
const deleted = await indexer.deleteOlderThan(["news", "ticket"], cutoff);
```

The call deletes only this tenant's rows whose `source_type` is in the list and whose `created_at` is before `cutoff`. It returns the total number of rows deleted. `created_at` is set when a chunk is inserted, so re-indexing a source gives its new chunks a fresh date.

### 2. Tune the batch size

Rows are deleted in batches, in no guaranteed order; the call keeps going until every matching row older than the cutoff is gone. Each batch runs in its own transaction, which keeps locks and WAL volume bounded on a large backlog. The default is 5000 rows; the valid range is 1 to 50000, and a value outside it throws.

```ts
import type { RagIndexer } from "pg-hybrid-rag";

declare const indexer: RagIndexer;

await indexer.deleteOlderThan(["news"], new Date("2026-01-01T00:00:00Z"), {
  batchSize: 1000,
});
```

Use a smaller batch if concurrent writers wait on the deletes. The call returns after the first batch smaller than `batchSize`.

## Notes

- The tenant comes from the indexer, so one call never touches another tenant. With RLS enabled, the connection must set `app.current_tenant_id` as for any other query. See [Isolate tenants with RLS](/how-to/multi-tenancy-rls).
- Batches already committed stay deleted if a later batch fails. The call then throws `RetentionIncompleteError`, whose `deleted` field is the number of rows already removed; if the first batch fails, the original database error is thrown instead. Run the call again to continue.
- The cutoff is exclusive: a row created exactly at `cutoff` is kept.
- Source types must not contain a comma.
- Deletes are permanent. Check the cutoff and source types before running against production.

## Related

- [RagIndexer reference](/reference/rag-indexer#deleteolderthan)
- [Migrations](/reference/migrations)
- [Chunk and index documents](/how-to/index-documents)

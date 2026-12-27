# Use several embedding models

A store is one documents table with a fixed vector size and a fixed embedder. With several stores, one database holds models of different dimensions. This guide adopts your current table, adds a second store, fills it and switches a tenant over.

It builds on [Save pipeline configs in Postgres](/how-to/saved-pipelines): the registry, connections and `help-center` config come from there.

Rules to plan around:

- One search uses one store. Results are not merged across models.
- The library writes a document to one store per call. During a trial you write every update to both.
- Settings that affect stored data cannot be edited. Create a new store instead.
- Vectors can have at most 2,000 dimensions.

## 1. Adopt the current table

`adopt()` registers `rag_documents` as the store named `default`, already `ready`. Its definition must describe how the existing rows were written; see [step 3 of the saved pipelines guide](/how-to/saved-pipelines#_3-register-a-store).

## 2. Create the second store

Creation needs a role that may create tables, so give `StoreManager` its own privileged connection:

```ts
import { type ProviderRegistry, StoreManager, type TransactionProvider } from "pg-hybrid-rag";

declare const registry: ProviderRegistry;
declare const setupProvider: TransactionProvider; // connects as the setup role

const stores = new StoreManager({ txProvider: setupProvider, registry, grantTo: ["rag_app"] });

await stores.create({
  name: "bge_m3",
  dimensions: 1024,
  embedder: {
    type: "openai-compatible",
    connection: "gpu-1",
    options: { model: "BAAI/bge-m3", queryPrefix: "", documentPrefix: "" },
  },
  normalizer: { type: "language" },
});
```

The table is `rag_documents_bge_m3`, with the RLS, CJK, BM25 and VectorChord features that `rag_documents` has. It has no vector index yet, and its status is `loading`. Repeating `create()` with the same definition returns the store; a different definition under the same name throws `StoreError`.

The repository's `examples/create-store.ts` does the same from environment variables.

### Call it from a running application

The same calls work inside a long-running process: `create()` runs in one transaction under a per-store advisory lock, a failure leaves nothing behind, and the status lives in the database, so other processes see it through `stores.get(name)`. Only registered implementations can be used.

### Why the application role shouldn't create tables

A table belongs to the role that creates it, and an owner can alter or drop its row-level security policies. An application role that could create store tables could remove tenant isolation on them, and it is the role that handles user requests. Keep table creation on a separate connection, and let `grantTo` give the application role `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the new table and `SELECT` on `rag_stores`.

The setup role needs `CREATE` on the schema and must own `rag_stores`. Use the same role that runs `ragMigrate`: later upgrades alter the store tables, which only their owner (or a superuser) can do.

On PostgreSQL 13 and 14, and on databases upgraded from them, every role can create objects in `public`. Remove that right with `REVOKE CREATE ON SCHEMA public FROM PUBLIC`, then grant `CREATE` to the setup role.

## 3. Fill the store while it is loading

A `loading` store cannot be activated. Save a config that points at it, and load that version explicitly:

```ts
import type { PipelineConfig, PipelineConfigStore, PipelineFactory } from "pg-hybrid-rag";

declare const configs: PipelineConfigStore;
declare const factory: PipelineFactory;
declare const current: PipelineConfig; // the active help-center config
declare const articles: Array<{ id: string; text: string }>;

const version = await configs.save(tenantId, "help-center", { ...current, store: "bge_m3" });
const trial = await factory.load(tenantId, "help-center", { version });

for (const article of articles) {
  await trial.indexer.indexText("article", article.id, article.text, { language: "en" });
}
```

`save()` does not copy settings from the old config for you. Review `search.defaults`, above all `vectorMinScore`, for the new model. Repeat this step for every tenant that will use the store.

## 4. Finalize

```ts
import type { StoreManager } from "pg-hybrid-rag";

declare const stores: StoreManager;

await stores.finalize("bge_m3");
```

`finalize()` builds the vector index and sets the status to `ready`. Load the documents first: it refuses an empty table unless you pass `allowEmpty: true`, and an IVFFlat index built on few rows has poor recall. The build blocks writes to this store, not searches, and not other stores. You can override the IVFFlat `lists` value with `{ lists }`.

`finalize()` turns `statement_timeout` off for its transaction. For an IVFFlat index it also raises `maintenance_work_mem` to what the build needs, up to 1024 MB. A build that needs more fails with a `StoreError` naming the amount. To allow it, pass `maintenanceWorkMemMb`, or set `MAINTENANCE_WORK_MEM_MB` for `examples/create-store.ts --finalize`:

```ts
import type { StoreManager } from "pg-hybrid-rag";

declare const stores: StoreManager;

await stores.finalize("bge_m3", { maintenanceWorkMemMb: 2048 });
```

## 5. Activate

```ts
import type { PipelineConfigStore } from "pg-hybrid-rag";

declare const configs: PipelineConfigStore;
declare const version: number;

await configs.activate(tenantId, "help-center", version);
```

Activation is per tenant and per config name. To roll back, activate the earlier version.

## Try a new model or chunker

Indexing a source replaces its chunks in that table. To compare two models, or two chunkers, on the same articles, you need two stores (for two chunkers, two stores with the same embedder), and every change must reach both: indexing, deletes and [retention](/how-to/retention).

```ts
import type { PipelineFactory } from "pg-hybrid-rag";

declare const factory: PipelineFactory;
declare const trialVersion: number;
declare const text: string;
declare const sourceId: string;

// fresh: a write must not go to a store that another process has just replaced.
const live = await factory.load(tenantId, "help-center", { fresh: true });
const trial = await factory.load(tenantId, "help-center", { version: trialVersion, fresh: true });

for (const { indexer } of [live, trial]) {
  await indexer.indexText("article", sourceId, text, { language: "en" });
}

// Deletes go to both stores too.
for (const { indexer } of [live, trial]) {
  await indexer.deleteSource("article", sourceId);
}
```

The two writes are separate transactions. If one fails, retry it, or the stores drift apart.

The example loads the live side from the active version. After you activate the trial version, that call returns the new store, so load the old version by number for as long as you want to be able to roll back. A search before `finalize()` works without a vector index, so compare relevance then, not speed.

## Change a store's settings

`update()` can change the connection, batch size, concurrency and timeouts. It rejects changes to the embedder type, model or prefixes, to the normalizer or segmenter options, and adding or removing either of the last two. Dimensions cannot be changed.

```ts
import type { StoreManager } from "pg-hybrid-rag";

declare const stores: StoreManager;

await stores.update("bge_m3", {
  embedder: {
    type: "openai-compatible",
    connection: "gpu-2",
    options: { model: "BAAI/bge-m3", queryPrefix: "", documentPrefix: "", timeoutMs: 10000 },
  },
});
```

Pass the complete reference; it replaces the stored one. The library cannot check that a new endpoint serves the same model, so make sure it does.

## Delete a store

There is no command for this. Do it by hand, in this order:

1. Move every tenant off the store: activate a version that uses another store. This query must return no rows:

   ```sql
   SELECT tenant_id, name, version FROM rag_pipeline_configs
   WHERE store = 'bge_m3' AND active;
   ```

2. Stop anything that still indexes into it.
3. Delete the configs, then the store row, then the table:

   ```sql
   BEGIN;
   DELETE FROM rag_pipeline_configs WHERE store = 'bge_m3';
   DELETE FROM rag_stores WHERE name = 'bge_m3';
   DROP TABLE rag_documents_bge_m3;
   COMMIT;
   ```

4. Restart long-running processes, or call `factory.invalidate()` in them. Deleting versions can free their numbers for reuse, and the factory caches a version loaded by number.

Keep the row and the table together: `ragMigrate` can fail on a store row whose table is missing. With row-level security, run these statements, including the query in step 1, as a superuser or `BYPASSRLS` role. Other roles see only the current tenant's configs, and the foreign key then rejects deleting the store row.

For the `default` store, delete only the configs and the store row. Never drop `rag_documents`.

## Related

- [Save pipeline configs in Postgres](/how-to/saved-pipelines)
- [Store reference](/reference/stores)
- [Configure embeddings](/how-to/configure-embeddings)
- [Isolate tenants with RLS](/how-to/multi-tenancy-rls)

# Stores

A store is one documents table plus what determines its contents: the vector size, embedder, and optional normalizer and segmenter. Stores let one database hold several embedding models. `StoreManager` creates and maintains them, and each is listed in [`rag_stores`](/reference/schema#rag-stores). For a walkthrough, see [Use multiple embedding models](/how-to/multiple-embedding-models).

The `default` store is the existing `rag_documents` table. Any other store `<name>` has the table `rag_documents_<name>` and the index prefix `rs_<name>_`.

## States

| Status | Meaning |
|---|---|
| `loading` | Created; no vector index yet. Load documents now, through `PipelineFactory.load(..., { version })`. |
| `ready` | Vector index built. Configs on this store can be activated. |

`create` produces `loading`, `finalize` moves it to `ready`, and `adopt` registers `default` as `ready`.

## StoreManager

<!-- no-check -->
```ts
new StoreManager({
  txProvider: TransactionProvider, // the owner of rag_stores, able to create tables
  registry: ProviderRegistry,
  grantTo?: string[],
  manageTransaction?: boolean, // default true
  logger?: RagLogger,
})

create(def: StoreDefinition): Promise<StoreRecord>
finalize(
  name: string,
  options?: { lists?: number; allowEmpty?: boolean; maintenanceWorkMemMb?: number },
): Promise<StoreRecord>
adopt(def: AdoptDefinition): Promise<StoreRecord>
update(name: string, providers: Partial<StoreProviders>): Promise<StoreRecord>
get(name: string): Promise<StoreRecord | null>
```

`StoreDefinition` is `{ name, dimensions, embedder, normalizer?, segmenter? }`; `AdoptDefinition` is the same without `name`. A `StoreRecord` is `{ name, tableName, dimensions, providers, status, schemaVersion }`.

Run `StoreManager` as the role that owns `rag_stores` and the store tables, normally the role that runs `ragMigrate`. With row-level security, a write to `rag_stores` by another role fails.

`grantTo` roles get `SELECT, INSERT, UPDATE, DELETE` on each table created or adopted, and `SELECT` on `rag_stores`. `adopt` therefore grants those four privileges on `rag_documents` itself. Grants are made when the store is first registered, not when a `create` or `adopt` call is repeated. Grant access to other tables, including `rag_pipeline_configs`, yourself. A role name must match `^[a-z_][a-z0-9_]{0,62}$`.

```ts
import { createDefaultRegistry, StoreManager } from "pg-hybrid-rag";

const stores = new StoreManager({
  txProvider,
  registry: createDefaultRegistry(),
  grantTo: ["app_role"],
});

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
// Load documents, then build the vector index.
await stores.finalize("bge_m3");
```

`create`, `adopt`, `finalize` and `update` each run in one transaction holding `pg_advisory_xact_lock` on `pg-hybrid-rag:store:<name>`. With `manageTransaction: false`, your provider's transaction holds the lock. `get` takes no lock. `create` and `finalize` also hold a shared lock that `ragMigrate` takes exclusively before it lists the stores, so a migration does not miss a store being created.

The library's own transaction runs at `READ COMMITTED`. With `manageTransaction: false`, use `READ COMMITTED` for yours, or a call can miss what another one has just committed. Settings that `finalize` makes then last until your transaction ends.

### create()

Creates the table, its indexes except the vector index, and the features `rag_documents` has (RLS, CJK, BM25). Repeating the same definition returns the existing store.

Refuses (`StoreError` unless noted):

- A name that does not match `^[a-z][a-z0-9_]{0,29}$`, or is `default`.
- `dimensions` outside 1 to 2000.
- A provider type that is not registered (`UnknownProviderError`).
- A provider ref with an unknown key, a `connection` that is missing where required or does not match `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`, or options that do not parse. The message names each field, for example `embedder.connection: ...`. These are refused before any SQL. An unknown key in the definition itself is refused too.
- A store of that name with a different definition. The message lists what differs, for example `already exists with a different definition: embedder.options.batchSize; change it with update()`. The hint appears when `update()` can change all of it.
- A table of that name without a `rag_stores` row.
- A database without `rag_documents` (`Error`).

### finalize()

Runs `ANALYZE`, builds the vector index, empties the pending lists of the GIN indexes so that searches use them right away, and sets `ready`. A `ready` store is returned unchanged. The index is `vchordrq` when the database uses VectorChord, else IVFFlat. `lists` defaults to `max(100, ceil(rows / 1000))` up to 1,000,000 rows, then `ceil(sqrt(rows))`, with `rows` taken from table statistics. The index build blocks writes to that store's table.

`finalize` sets `statement_timeout` to `0` for its transaction. For IVFFlat it raises `maintenance_work_mem` to what the build needs, up to 1024 MB, and never lowers the server's setting. `maintenanceWorkMemMb` (a positive integer) sets the amount instead, and may exceed 1024.

Refuses, with `StoreError`:

- An unknown store, or a `lists` or `maintenanceWorkMemMb` that is not a positive integer.
- A missing table, or one the current role does not own (`the current role does not own table <table>`).
- An empty table, unless `allowEmpty: true`.
- A build that needs more than 1024 MB when `maintenanceWorkMemMb` is not set. The message gives the amount.
- A role that cannot write `rag_stores` (`the current role cannot write rag_stores`). `update` refuses it too.

### adopt()

Registers `rag_documents` as the `default` store. Repeating the same definition returns it. Refuses `dimensions` that differ from the `embedding` column, a different definition of an existing `default` store, and the same provider problems as `create`.

### update()

Replaces whole provider refs, for example to change a connection, batch size or timeout. It refuses:

- A key other than `embedder`, `normalizer` or `segmenter`, or an unknown store.
- Adding or removing a normalizer or segmenter.
- A different `type`.
- A changed option that affects stored data. For the built-in embedder these are `model`, `queryPrefix` and `documentPrefix`; for the built-in normalizer and segmenter, every option.
- A ref that `create` would refuse.

To change any of these, create a new store.

## Features and upgrades

A new store takes its features from the Postgres catalog for `rag_documents`. After its migrations, [`ragMigrate`](/reference/migrations) applies newly enabled features to every store table. RLS is applied first, to `rag_pipeline_configs`, `rag_stores` and every store table; a table that cannot be isolated does not stop the others, and `ragMigrate` then rejects.

## Use a store table without the factory

[`PostgresRagDatabase`](/reference/postgres-rag-database) takes `table` together with `indexPrefix`. [`CachingMetadataCatalog`](/reference/metadata-catalog) takes `table` (default `rag_documents`) to read observed attribute keys from a store table. Stop words, synonyms and the metadata registry are shared by all stores.

```ts
import { CachingMetadataCatalog, PostgresRagDatabase } from "pg-hybrid-rag";

const db = new PostgresRagDatabase(txProvider, {
  table: "rag_documents_bge_m3",
  indexPrefix: "rs_bge_m3_",
});
const catalog = new CachingMetadataCatalog({ txProvider, table: "rag_documents_bge_m3" });
```

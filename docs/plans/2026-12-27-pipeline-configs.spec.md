# Spec: stored pipeline configs, provider registry and stores

**Status:** approved 2026-12-27. Plain-language plan: [review plan](2026-12-27-pipeline-configs.review.md).

## Intent

Today every index and search pipeline is wired by hand in code. This adds an optional layer that builds both from a config saved in Postgres, so the team can change chunkers, rerankers and thresholds without a deployment, and can run more than one embedding model in one database.

## Goals

- Build a matching indexer and search pipeline from a tenant ID and a config name.
- Choose any registered implementation by name, including ones the app supplies.
- Several configs per tenant; several embedding models per database, with different dimensions.
- Create stores from a setup script now, and **from a running app later without a redesign**.
- Existing constructors and existing data keep working with no change.

## Non-goals

- Searching several stores in one query, or merging results across embedding models.
- Writing one document to two stores automatically during a trial.
- An admin UI, customer-edited configs, or one config shared by many tenants.
- A command that deletes a store. Vectors above 2,000 dimensions.

## Diagrams

```mermaid
flowchart LR
  APP["App code"] -->|"registers implementations, connections"| F["PipelineFactory"]
  CFG[("rag_pipeline_configs")] --> F
  ST[("rag_stores")] --> F
  F --> IX["RagIndexer + chunker"]
  F --> SP["RagPipeline + defaults"]
  IX --> T1[("rag_documents_bge_m3")]
  SP --> T1
  SM["StoreManager (setup role)"] -->|"create, finalize"| ST
  SM -->|"DDL"| T1
```

```mermaid
stateDiagram-v2
  [*] --> loading: create() or adopt()
  loading --> loading: index documents
  loading --> ready: finalize()
  ready --> [*]
```

`adopt()` registers the existing `rag_documents` table and goes straight to `ready`, because its indexes already exist.

## Decided

### Stores

A store is one documents table plus everything that determines what is stored in it.

| Column of `rag_stores` | Meaning |
|---|---|
| `name` (primary key) | `^[a-z][a-z0-9_]{0,29}$`; `default` is reserved for `adopt()` |
| `table_name` | Generated: `rag_documents_<name>`, or `rag_documents` for `default` |
| `dimensions` | Fixed vector size, 1 to 2,000 |
| `config` JSONB | `embedder`, optional `normalizer` and `segmenter` |
| `status` | `loading` or `ready` |
| `schema_version` | Table layout version, used by upgrades |

- `rag_stores` is shared by all tenants and has no RLS. It holds no tenant data and no secrets.
- A store's table inherits the features the database already has (RLS, CJK, BM25, VectorChord), read from the Postgres catalog for `rag_documents`, so it also works when the SQL was applied by another tool. They are not options, so a store cannot be created without RLS in a database that uses it.
- Turning a feature on later must reach existing stores too. The migration that enables RLS covers only `rag_documents`, so `ragMigrate` then applies any newly enabled feature to every store table, and fails if it cannot. RLS is applied to the tables first.
- Changing an option that affects stored data is always rejected; create a new store instead. Connection, batch size and timeouts can be changed with `update()`.

<!-- no-check -->
```ts
const stores = new StoreManager({ txProvider: setupTxProvider, registry, grantTo: ["app_role"] });

await stores.create({
  name: "bge_m3",
  dimensions: 1024,
  embedder: { type: "openai-compatible", connection: "gpu-1",
              options: { model: "BAAI/bge-m3", queryPrefix: "", documentPrefix: "" } },
  normalizer: { type: "language" },
});
await stores.finalize("bge_m3");   // builds the vector index, sets status to ready
await stores.adopt({ dimensions: 384, embedder: { /* ... */ } }); // existing table as "default"
await stores.update("bge_m3", { embedder: { /* new connection or timeout */ } });
await stores.get("bge_m3");        // status, for polling
```

### What makes runtime creation possible later

The script and a running app call the same `StoreManager`. These rules hold from the first version:

| Rule | Why it matters at runtime |
|---|---|
| Table DDL is generated in TypeScript, not read from `.sql` files | Works inside bundled apps |
| `StoreManager` takes its own `TransactionProvider` | The app's normal role never needs table-creation rights |
| `grantTo` gives the app role access to the new table | The table belongs to the setup role |
| `create()` runs in one transaction under a per-store advisory lock | Two processes can call it at once; a failure leaves nothing behind |
| Repeating `create()` with the same definition returns the store; a different definition fails | Safe to retry |
| Status lives in the database | Other processes can see progress; no restart needed |
| `connections` is an object or an async function `(name) => Connection` | A new endpoint can come from a secret manager without a deployment |
| `ragMigrate` upgrades every table listed in `rag_stores` | Stores created at runtime are not missed |

A runtime-created store can still use only registered implementations. A new kind of embedder needs code, so it needs a deployment.

### Vector index timing

- `create()` builds every index except the vector index, because IVFFlat built on an empty table has poor recall.
- `finalize()` runs `ANALYZE`, reads the row estimate, builds the index, then sets `ready`. It refuses an empty table unless `allowEmpty: true`.
- IVFFlat `lists`: `max(100, rows / 1000)` up to 1 million rows, then `sqrt(rows)`; can be overridden.
- The build blocks writes to that store, not searches. Only one store is affected.
- The row count comes from table statistics, not `count(*)`: with forced RLS the setup role would count zero rows.

### Configs

`rag_pipeline_configs`: `tenant_id`, `name`, `version`, `store` (foreign key), `config` JSONB, `active`, `created_at`. Primary key `(tenant_id, name, version)`; a partial unique index allows one active version per name. Tenant RLS and FORCE when `rls` is on.

```json
{
  "schemaVersion": 1,
  "store": "bge_m3",
  "database": { "fts": { "type": "tsvector" }, "ivfflatProbes": 10 },
  "index": { "chunker": { "type": "built-in", "options": { "tokenLimit": 512, "overlap": 75 } } },
  "search": {
    "reranker": { "type": "cohere-compatible", "connection": "gpu-1",
                  "options": { "model": "BAAI/bge-reranker-v2-m3" } },
    "languageDetector": { "type": "eld", "options": { "languages": ["en", "ar", "th"] } },
    "defaults": { "vectorMinScore": 0.4, "rerank": true, "rerankCandidates": 30 }
  }
}
```

<!-- no-check -->
```ts
const configs = new PipelineConfigStore({ txProvider, registry });
const version = await configs.save(tenantId, "help-center", config); // inactive draft
await configs.activate(tenantId, "help-center", version);            // also how you roll back
await configs.list(tenantId);
```

- Versions are never edited. Saving creates the next number.
- `save()` validates everything it can without calling a model: types, unknown keys, option ranges, and combinations (for example `rerank: true` without a reranker). Errors name the JSON path.
- `activate()` requires the store to be `ready` and the features the config uses to be installed.

### Registry

<!-- no-check -->
```ts
const registry = createDefaultRegistry();
registry.register("languageDetector", "eld", eldDefinition(eld)); // eld from "eld/large"
registry.register("chunker", "chonkie-recursive", {
  parse: parseChonkieOptions,                        // throws, naming the bad option
  create: (options, ctx) => createChonkieChunker(options),
});
```

| Kind | Registered by default |
|---|---|
| `embedder` | `openai-compatible` |
| `chunker` | `built-in` |
| `reranker` | `cohere-compatible`, `tei` (both new) |
| `normalizer` / `segmenter` | `language` / `intl` |
| `fts` | `tsvector`, `bm25` |
| `filterModel` / `queryTranslator` | `openai-compatible` |
| `languageDetector` | none; the app registers `eld` |

- A definition has `parse(options)`, `create(options, ctx)` and optional `dataOptions`: the options that affect stored data. If omitted, all of them count, which is the safe default.
- `ctx` has the resolved connection, the store's segmenter and the logger. It has no tenant, so tenants with the same provider settings share one instance.
- Registering a name twice, or loading an unregistered name, is an error. The second lists the registered names.
- Built-in definitions reject `apiKey` and `baseUrl` inside `options`. Configs name a connection instead.

### Factory

<!-- no-check -->
```ts
const factory = new PipelineFactory({
  registry,
  connections: { "gpu-1": { baseUrl, apiKey } },
  txProvider: (tenantId) => tenantProvider(tenantId), // or one provider when RLS is off
  manageTransaction: false,
  logger,
});
const { indexer, pipeline, db, version } = await factory.load(tenantId, "help-center");
await indexer.indexText("article", id, text, { language: "en" });
await pipeline.search("reset password", { language: "en" });
```

- `load(tenantId, name, { version })` opens a draft. This is how a `loading` store gets filled and how a trial is compared before activation.
- The active version is cached for 30 seconds. `invalidate()` clears it. A loaded pipeline never changes underneath its caller.
- The factory passes one segmenter to the database, indexer, pipeline and chunker, and applies a synchronous normalizer to stop words.
- Stop words, synonyms and the metadata catalog use the existing loaders. `logger`, `tracer` and `manageTransaction` stay in code.

### Changes to existing classes (all additive)

| Class | Change |
|---|---|
| `PostgresRagDatabase`, `CachingMetadataCatalog` | Optional `table`, default `rag_documents`, checked against a strict name pattern |
| `FtsContext` / `FtsStrategy` | Context carries the table and index prefix as an optional field, set only for a non-default table. A strategy must declare `supportsCustomTable`, or a non-default table is refused |
| `RagIndexer` | Optional `chunker`, and `indexText()`, which accepts sync and async chunkers and requires a language |
| `RagPipeline` | Optional `searchDefaults`; call options win. Only when `searchDefaults` is set, a call option of `undefined` keeps the default; otherwise options merge exactly as today |
| `ragMigrate` | Migrations 025 (both tables) and 026 (RLS), then the store upgrade step. The step is skipped when `rag_stores` does not exist, for example with an older copied `sqlDir` |

A per-call `languages` replaces the stored `language`, `languages`, `fallbackLanguages`, `minMatch` and `fallbackMinMatch`, because the pipeline rejects `languages` combined with fallback. A per-call `fallbackLanguages` replaces only the stored `languages`.

### Existing clients

| Client setup | Effect of upgrading |
|---|---|
| Uses the classes directly | None. No new required option, and the same SQL on `rag_documents` |
| Runs `ragMigrate` | Two new empty tables. No change to `rag_documents`, no backfill, no long lock |
| Applies the SQL files with its own tool | 025 and 026 are needed only to use stores and configs |
| Custom `RagDatabase`, embedder, reranker or chunker | None. Those interfaces do not change |
| Custom `FtsStrategy` | None on `rag_documents`; must declare `supportsCustomTable` to be used with another store |
| Old and new library versions on one migrated database | Both work; old versions never read the new tables |

Released as 0.8.0, so a `^0.7.x` range does not pick it up automatically.

## Constraints

- No runtime dependencies, no environment variables, strict TypeScript, parameterized SQL. Identifiers are inlined only after pattern validation.
- With the default table, generated SQL stays byte-for-byte the same as today.
- Index names use `rs_<store>_<suffix>`, which keeps the longest one within Postgres' 63-byte limit.

## Done looks like

- One database holds a 384- and a 1,024-dimension store; one tenant indexes and searches both through two configs, with no rows crossing over.
- Changing a reranker or threshold by activating a version takes effect within 30 seconds with no restart, and activating the old version reverts it.
- Two simultaneous `create()` calls produce one store. A failed `create()` leaves no table and no row.
- `create()` and `finalize()` succeed from a long-running process using a separate setup role, while the app role cannot create tables.
- A store's table has the same columns, indexes, trigger and policies as `rag_documents` in the same database (compared from the Postgres catalog).
- With RLS on, a tenant cannot read another tenant's rows in a store or another tenant's configs.
- On a store table, every search leg uses its own index (existing EXPLAIN harness).
- A misspelled type, option, connection or store fails with an error that names it.
- Enabling RLS on a database that already has stores isolates every store table.
- SQL recorded from 0.7.5 before any change matches the new version for the default table, across search, indexing, export and cleanup.
- The new version works on a database migrated only to 024, as long as stores and configs are not used.
- All existing tests pass unchanged, apart from those that list the migration files.

## Left to the plan

File layout, task order, error class names, and how option parsing is shared between definitions.

## Not verified yet

- `eld` size and exports were read from version 2.1.1; memory use was not measured.
- The Cohere-style and TEI request formats come from this repo's rerank guide. The TEI format should be confirmed against a running TEI version.
- Store DDL, `finalize()` and the locking behavior have not been run against Postgres. The integration tests above are the check.

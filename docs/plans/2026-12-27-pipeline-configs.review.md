# Stored pipeline configs and stores: review plan

**Status:** DRAFT, awaiting approval. Technical design with interfaces and table layouts: [spec](2026-12-27-pipeline-configs.spec.md).

## Summary
Today each indexing and search pipeline is wired by hand in code. This adds an optional layer that builds both from a config saved in the database. Implementations such as chunkers, embedders and rerankers are registered by name, and a config picks from them. Each embedding model gets its own table, called a store, so one tenant can use several models with different vector sizes. A setup script creates stores for now; the same functions can be called from a running app later without a redesign.

## What you will get
- Load a ready-to-use indexer and search pipeline from a tenant and a config name.
- Several configs per tenant, each with numbered versions, activation and rollback.
- Several embedding models in one database.
- A registry with the library's own implementations built in, plus one-line registration for `eld`, Chonkie or your own.
- Built-in Cohere-style and TEI rerankers.
- Indexing straight from text, using the config's chunker.
- An example script that creates, fills and finalizes a store.
- No change needed in existing clients' code or data. Upgrading adds two empty tables; everything else is opt-in. The current table can be registered as the default store.

## What will be built
| Part | What it does | Size | Built by |
|---|---|---|---|
| Table choice in the database adapter | Lets search, indexing, export and cleanup work on a named table | M | a careful helper |
| Rerankers | Adds the Cohere-style and TEI clients with timeouts and retries | S | a fast helper |
| Registry | Holds named implementations and checks their options | M | a careful helper |
| Text indexing | Lets the indexer chunk text itself | S | a fast helper |
| Search defaults | Lets a pipeline carry saved search settings | S | a careful helper |
| Migrations | Adds the two new tables, tenant isolation and the store upgrade step | M | a careful helper |
| Store manager | Creates, adopts, updates and finalizes stores safely | L | a careful helper |
| Config storage | Validates, saves, activates and lists config versions | M | a careful helper |
| Pipeline factory | Builds and caches matching pipelines from a config | M | a careful helper |
| Real-database checks | Proves isolation, index use, locking and failure cleanup | M | a careful helper |
| Guides and example script | Explains setup, trials and switching models | M | a fast helper |

## How it fits together
```mermaid
flowchart LR
  A["Your app"] --> F["Pipeline factory"]
  R["Registry"] --> F
  C[("Saved configs")] --> F
  F --> I["Indexer"]
  F --> S["Search pipeline"]
  I --> T[("Store: one table per model")]
  S --> T
  X["Setup script now, app later"] --> M["Store manager"]
  M --> T
```

## How it gets built
Work stays on a local branch. Nothing is pushed, merged or published without asking you.
```mermaid
flowchart TB
  subgraph W1["In parallel"]
    A["Table choice in adapter"]
    B["Rerankers"]
    C["Registry"]
    D["Text indexing"]
    E["Search defaults"]
    G["Migrations"]
  end
  G --> H["Store manager"]
  G --> J["Config storage"]
  H --> K["Pipeline factory"]
  J --> K
  K --> L["Real-database checks"]
  L --> N["Guides and example"]
```

## Decisions you can change
- **Settings that depend on the model must be stated:** the minimum vector score and the query and document prefixes are required in saved configs (default) | fall back to the library defaults. Those defaults suit e5 models and quietly hurt others such as bge-m3.
- **Config changes take effect:** within 30 seconds (default) | another interval.
- **Store settings that affect stored data:** can never be changed, so you create a new store (default) | can be changed while the store is empty.
- **Finalizing a store:** pauses writes to that store while its vector index builds (default) | builds without pausing, which is slower and needs a special connection.
- **Quality benchmark:** skip it, because the tests will prove the default table's queries are unchanged (default) | also run the full Arabic and Thai benchmark, about 20 minutes on the GPU.

## Risks
- **Editing many queries could break search.** The queries for the existing table must stay identical, and a test checks it.
- **A store could miss tenant isolation.** Stores copy the database's isolation setting automatically, and a test compares the two tables.
- **Tenant isolation could be switched on after stores exist.** The migration step then applies it to every store, and a test checks it.
- **A store's layout could drift from the main table as migrations are added.** The same comparison test fails when that happens.
- **A custom full-text component could search the wrong table.** It is refused on other stores until it declares support.
- **The two reranker services may change their formats.** TEI needs checking against the version you run.

## Out of scope
- Searching several stores at once, or merging results across models.
- Writing to two stores automatically during a trial; the app indexes into both.
- An admin screen, customer-edited configs, or one config shared by many tenants.
- A command to delete a store; the guide will show the manual steps.
- Models with more than 2,000 dimensions.

## How we will know it works
- One tenant searches a 384-dimension and a 1,024-dimension store through two configs, with no mixing.
- Activating a config version changes search behavior within 30 seconds without a restart; reactivating the old one reverts it.
- Two processes creating the same store at once end up with exactly one.
- A store can be created and finalized from a running process that uses a separate setup role.
- With tenant isolation on, no tenant sees another tenant's data or configs.
- A misspelled name in a config gives an error that names it.
- The new version runs existing search and indexing code on a database that has not had the new migrations.
- Existing tests still pass, apart from updating the ones that list migration files.

## Rough time and cost
About 25 to 45 minutes of my working time, including the real-database checks and excluding the optional benchmark. This is rough until the detailed plan is written. I have no reliable basis for a cost figure yet.

# Save pipeline configs in Postgres

This guide builds an indexer and a search pipeline from a versioned config stored in Postgres, so you can change the chunker, reranker or thresholds without a deployment. It is optional: the constructors work as before.

Two records are involved:

- A **store** is one documents table plus everything that decides what is stored in it: dimensions, embedder, and optional normalizer and segmenter. All tenants share it.
- A **pipeline config** belongs to one tenant. It names a store and holds the chunker, the database options and the search settings. Each save creates a new version.

## Before you begin

- Run `ragMigrate` with this library version. Migration 025 creates `rag_stores` and `rag_pipeline_configs`. See [Run migrations](/how-to/run-migrations).
- Have a setup role for creating stores: use the role that ran `ragMigrate`. See [Why the application role shouldn't create tables](/how-to/multiple-embedding-models#why-the-application-role-shouldn-t-create-tables).
- With row-level security, grant the application role access to `rag_pipeline_configs`, and use a per-tenant provider. See [Isolate tenants with RLS](/how-to/multi-tenancy-rls#use-saved-pipelines-with-rls).

## 1. Share one registry

A config names its implementations by type. The registry maps each name to code. `createDefaultRegistry()` holds the built-in ones; add the language detector yourself, because it uses the `eld` package that you install:

<!-- no-check -->
```ts
// rag-registry.ts
import { eld } from "eld/large";
import { createDefaultRegistry, eldDefinition } from "pg-hybrid-rag";

export const registry = createDefaultRegistry();
registry.register("languageDetector", "eld", eldDefinition(eld));
```

Import this module in every process that saves or loads configs or manages stores, including scripts and workers. A process that lacks a registration fails with `UnknownProviderError`, which lists the registered names. Register your own embedder, chunker or reranker the same way. See the [pipeline config reference](/reference/pipeline-configs).

## 2. Keep connections in code

A config holds a connection name, never a URL or an API key. Your application supplies the values, from an object or an async function:

```ts
import type { ConnectionSource } from "pg-hybrid-rag";

declare function readSecret(name: string): Promise<{ baseUrl: string; apiKey?: string }>;

// A fixed object...
const fixed: ConnectionSource = {
  "gpu-1": { baseUrl: "http://localhost:8080/v1", apiKey: "change-me" },
};
// ...or a lookup, so that a new secret value needs no deployment.
const SECRETS: Record<string, string> = { "gpu-1": "rag/gpu-1" };
const lookedUp: ConnectionSource = (name) => {
  if (!Object.hasOwn(SECRETS, name)) throw new Error("unknown connection");
  return readSecret(SECRETS[name]);
};
```

The name comes from a stored config, so look it up in an allow-list. Don't pass it straight to a secret store, or a config could read any secret the application can.

A connection name must match `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`. `baseUrl` must be an `http` or `https` URL without a user name or password; put the credential in `apiKey`.

To split reranking between several llama.cpp servers that run the same model, list the extra ones in `replicaUrls`. They share the connection's `apiKey`. The saved config doesn't change: its reranker has the type `llama-cpp` and names the connection. Other built-in provider types refuse a connection with `replicaUrls`.

```ts
import type { ConnectionSource } from "pg-hybrid-rag";

const withReplicas: ConnectionSource = {
  "cpu-rerank": {
    baseUrl: "http://localhost:8083/v1",
    replicaUrls: ["http://localhost:8084/v1"],
    apiKey: "change-me",
  },
};
```

A built provider keeps the connection it was created with. After you change the URL or key behind a name, restart or call `factory.invalidate()` with no arguments.

## 3. Register a store

To keep using your existing `rag_documents` table, adopt it as the `default` store. To add a table for another model, see [Use several embedding models](/how-to/multiple-embedding-models).

```ts
import { type ProviderRegistry, StoreManager, type TransactionProvider } from "pg-hybrid-rag";

declare const registry: ProviderRegistry;
declare const setupProvider: TransactionProvider; // connects as the setup role

const stores = new StoreManager({ txProvider: setupProvider, registry, grantTo: ["rag_app"] });

await stores.adopt({
  dimensions: 384, // must equal the size of rag_documents.embedding
  embedder: {
    type: "openai-compatible",
    connection: "gpu-1",
    options: {
      model: "intfloat/multilingual-e5-small",
      queryPrefix: "query",
      documentPrefix: "passage",
    },
  },
});
```

Describe the embedder, normalizer and segmenter **that wrote the rows already in the table**. `adopt()` checks the dimensions only; it cannot check the rest.

`queryPrefix` and `documentPrefix` are required, even when empty. The prefixes change the stored vectors, and the embedder's own defaults (`"query"` and `"passage"`) suit only some model families. For a model that expects raw text, set both to `""`.

## 4. Save and activate a config

```ts
import { PipelineConfigStore, type ProviderRegistry, type TransactionProvider } from "pg-hybrid-rag";

declare const registry: ProviderRegistry;
declare const txProvider: TransactionProvider;

const configs = new PipelineConfigStore({ txProvider, registry });

const version = await configs.save(tenantId, "help-center", {
  schemaVersion: 1,
  store: "default",
  index: { chunker: { type: "built-in", options: { tokenLimit: 512, overlap: 75 } } },
  search: {
    reranker: {
      type: "cohere-compatible",
      connection: "gpu-1",
      options: { model: "BAAI/bge-reranker-v2-m3" },
    },
    defaults: { vectorMinScore: 0.8, rerank: true, rerankCandidates: 30 },
  },
});

await configs.activate(tenantId, "help-center", version);
```

`search.defaults.vectorMinScore` is required. The pipeline's own default, `0.8`, is calibrated for e5 models, and with other models it can silently remove every vector result. Choose a value for your model; see [Tune relevance](/how-to/tune-relevance).

Saved configs have [limits](/reference/pipeline-configs#limits). For example, `overlap` (default 75) can be at most half of the chunk size, so a `tokenLimit` below 150 needs a smaller `overlap`.

`save()` creates an inactive version and checks what it can without calling a model: unknown keys and types, option ranges, and combinations such as `rerank: true` without a reranker. A `ConfigValidationError` names each JSON path. `activate()` validates the stored config again, and requires the store to be `ready` and BM25 to be installed when the config uses it. The factory also validates a config when it first builds its pipeline.

## 5. Load, index and search

```ts
import {
  type ConnectionSource,
  PipelineFactory,
  type ProviderRegistry,
  type TransactionProvider,
} from "pg-hybrid-rag";

declare const registry: ProviderRegistry;
declare const connections: ConnectionSource;
declare const txProvider: TransactionProvider;

declare const sourceId: string;

const factory = new PipelineFactory({ registry, connections, txProvider });

// For writes, read the active version from the database, not the cache.
const { indexer } = await factory.load(tenantId, "help-center", { fresh: true });
const { pipeline } = await factory.load(tenantId, "help-center");

await indexer.indexText("article", sourceId, "How to reset your password...", { language: "en" });
const results = await pipeline.search("reset password", { language: "en" });
```

`indexText` chunks with the configured chunker and requires a `language`. Options you pass to `search` override the saved defaults.

When `search.defaults` has no `language`, pass one on every `search()` call; `save()` does not require it in the config. The one exception: a `languages` filter with exactly one entry, saved or passed, also serves as the query language. With `fallbackLanguages`, only `language` works. A `languages` filter passed on a call also replaces the saved `language`, so with several entries, pass `language` with it.

Keep one factory, and call `load()` for each request rather than holding on to the result. The factory caches the active version for 30 seconds (`cacheTtlMs`), so other processes pick up an activation within that time. `factory.invalidate(tenantId, "help-center")` clears it at once in the current process.

Pass `{ fresh: true }` when you index or delete. Without it, a process can keep writing to the previous version's store for up to `cacheTtlMs` after another process activates a new one.

## 6. Change and roll back

Versions are never edited. To change a setting, save again, try the draft, then activate it:

```ts
import type { PipelineConfigStore, PipelineFactory } from "pg-hybrid-rag";

declare const factory: PipelineFactory;
declare const configs: PipelineConfigStore;
declare const version: number;

const draft = await factory.load(tenantId, "help-center", { version });
await draft.pipeline.search("reset password", { language: "en" });

await configs.activate(tenantId, "help-center", version);

// Roll back: activate an earlier version.
const versions = await configs.list(tenantId);
const previous = versions.find((v) => v.name === "help-center" && v.version === version - 1);
if (previous) await configs.activate(tenantId, "help-center", previous.version);
```

Activating a version does not re-index anything. A new chunker applies only to documents indexed after the change. To compare chunkers on the same articles, use [two stores](/how-to/multiple-embedding-models#try-a-new-model-or-chunker).

## Register your own provider

A provider needs a definition when it takes a function or a package from your application, or when the library has no client for it. This one adds a chunker that starts each chunk with the article's title, which a JSON config can't express on its own:

```ts
import { Chunker, createDefaultRegistry, type ProviderDefinition } from "pg-hybrid-rag";

const titledChunker: ProviderDefinition<"chunker", { tokenLimit: number }> = {
  // Runs on save, activate and load. Reject what you don't know, so typing errors surface early.
  parse({ tokenLimit = 512, ...rest }) {
    const unknown = Object.keys(rest);
    if (unknown.length > 0) throw new Error(`unknown option "${unknown[0]}"`);
    if (typeof tokenLimit !== "number" || !Number.isInteger(tokenLimit) || tokenLimit < 150) {
      throw new Error('option "tokenLimit" must be an integer of at least 150');
    }
    return { tokenLimit };
  },
  create: ({ tokenLimit }) =>
    new Chunker({
      tokenLimit,
      prefixFn: (metadata) => (metadata.title ? `[${metadata.title}]` : undefined),
    }),
};

export const registry = createDefaultRegistry();
registry.register("chunker", "titled", titledChunker);
```

A config then selects it with `"chunker": { "type": "titled", "options": { "tokenLimit": 256 } }`, and you pass the title when you index: `indexText("article", id, text, { language: "en", metadata: { title } })`.

`create` receives a second argument, a `ProviderContext`, with the resolved `connection` (URL and API key), the store's `segmenter` and the `logger`, each only when there is one. For a provider that calls a service, set `requiresConnection: true` and read `connection` there, so that the URL and key never enter the config. In a definition for an embedder, normalizer or segmenter, use `dataOptions` to list the options that change stored data. The [reference](/reference/pipeline-configs#providerregistry) describes every member.

## Related

- [Use several embedding models](/how-to/multiple-embedding-models)
- [Pipeline config reference](/reference/pipeline-configs)
- [Store reference](/reference/stores)
- [Reranker reference](/reference/rerankers)

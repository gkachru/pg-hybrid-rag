import { describe, expect, it } from "bun:test";
import { buildProviders } from "../src/config/buildProviders.js";
import { PipelineFactory, type PipelineFactoryConfig } from "../src/config/PipelineFactory.js";
import { createDefaultRegistry, ProviderRegistry } from "../src/config/registry.js";
import type {
  PipelineConfig,
  ProviderContext,
  ProviderKind,
  ProviderRef,
  StoreFeatures,
  StoreRecord,
} from "../src/config/types.js";
import { ConfigNotFoundError, ConfigValidationError, StoreError } from "../src/errors.js";
import type { TransactionProvider } from "../src/interfaces.js";
import { AttributeValidationError } from "../src/metadata/attributes.js";
import { FilterValidationError } from "../src/metadata/filterSchema.js";
import type { RagResult } from "../src/types.js";

const segmenter = () => ({
  segment: (t: string) => t,
  segmentsLanguage: () => false,
});

const STORE: StoreRecord = {
  name: "e5",
  tableName: "rag_documents_e5",
  dimensions: 3,
  providers: {
    embedder: { type: "fake", connection: "gpu" },
    normalizer: { type: "upper" },
    segmenter: { type: "fake" },
  },
  status: "ready",
  schemaVersion: 1,
};

const CONFIG: PipelineConfig = {
  schemaVersion: 1,
  store: "e5",
  index: { chunker: { type: "fake" } },
  search: { defaults: { vectorMinScore: 0.4 } },
};

interface World {
  active: number;
  configs: Map<number, PipelineConfig>;
  store: StoreRecord;
  features: StoreFeatures;
  stopWords: Array<{ language: string; word: string }>;
}

function world(): World {
  return {
    active: 1,
    configs: new Map([[1, CONFIG]]),
    store: structuredClone(STORE),
    features: { rls: false, forceRls: false, cjk: false, bm25: false, vectorchord: false },
    stopWords: [],
  };
}

function setup(
  overrides: Partial<PipelineFactoryConfig> = {},
  w: World = world(),
  internals: { pendingMs?: number } = {},
) {
  const created: Array<{ kind: ProviderKind; ctx: ProviderContext; instance: unknown }> = [];
  const failures = { reranker: 0 };
  const registry = new ProviderRegistry();
  const define = (kind: ProviderKind, type: string, make: (ctx: ProviderContext) => object) => {
    const definition = {
      parse: (o: Record<string, unknown>) => o,
      create: (_o: unknown, ctx: ProviderContext) => {
        const instance = make(ctx);
        created.push({ kind, ctx, instance });
        return instance;
      },
    };
    // biome-ignore lint/suspicious/noExplicitAny: fake definitions stand in for every kind
    registry.register(kind, type, definition as any);
  };
  define("embedder", "fake", () => ({
    embedQuery: async () => [1, 2, 3],
    embedDocuments: async (t: string[]) => t.map(() => [1, 2, 3]),
  }));
  define("normalizer", "upper", () => ({ normalize: (t: string) => t.toUpperCase() }));
  define("normalizer", "async", () => ({ normalize: async (t: string) => t.toUpperCase() }));
  define("segmenter", "fake", segmenter);
  define("chunker", "fake", () => ({ chunk: () => [] }));
  define("reranker", "flaky", () => {
    if (failures.reranker-- > 0) throw new Error("boom");
    return { rerank: async () => [] };
  });

  const sql: string[] = [];
  const tx: TransactionProvider = {
    withConnection: (fn) =>
      fn({
        query: async <T>(text: string, params: unknown[]): Promise<T[]> => {
          sql.push(text);
          if (text.includes("SELECT") && text.includes("rag_stop_words")) return w.stopWords as T[];
          if (text.includes("FROM rag_synonyms")) return [];
          if (text.includes("SELECT") && text.includes("rag_pipeline_configs")) {
            const version = (params[2] as number | undefined) ?? w.active;
            const config = w.configs.get(version);
            if (!config || params[1] !== "help") return [];
            return [
              {
                tenant_id: params[0],
                name: "help",
                version,
                config,
                active: true,
                created_at: new Date(),
              },
            ] as T[];
          }
          if (text.includes("SELECT") && text.includes("rag_stores")) {
            const s = w.store;
            if (params[0] !== s.name) return [];
            return [
              {
                name: s.name,
                table_name: s.tableName,
                dimensions: s.dimensions,
                config: s.providers,
                status: s.status,
                schema_version: s.schemaVersion,
              },
            ] as T[];
          }
          const f = w.features;
          return [
            {
              rls: f.rls,
              force_rls: f.forceRls,
              cjk: f.cjk,
              bm25: f.bm25,
              vectorchord: f.vectorchord,
            },
          ] as T[];
        },
      }),
  };

  const warnings: string[] = [];
  const factory = new PipelineFactory(
    {
      registry,
      connections: { gpu: { baseUrl: "http://gpu", apiKey: "FAKEKEY-gpu" } },
      txProvider: tx,
      logger: { info: () => {}, warn: (_o, msg) => warnings.push(msg) },
      ...overrides,
    },
    internals,
  );
  const count = (kind: ProviderKind) => created.filter((c) => c.kind === kind).length;
  const reads = (table: string) => sql.filter((q) => q.includes(`FROM ${table}`)).length;
  return { factory, w, created, count, warnings, failures, tx, sql, reads };
}

const field = (target: object, name: string) =>
  (target as unknown as Record<string, unknown>)[name];

const withSearch = (search: Partial<PipelineConfig["search"]>): PipelineConfig => ({
  ...CONFIG,
  search: { ...CONFIG.search, ...search },
});

describe("PipelineFactory", () => {
  it("builds the loaded pipeline from config and store", async () => {
    const { factory, sql } = setup();
    const loaded = await factory.load("t1", "help");
    expect(loaded.version).toBe(1);
    expect(loaded.store.tableName).toBe("rag_documents_e5");
    await loaded.db.deleteBySource("t1", "article", "1");
    expect(sql.at(-1)).toContain("DELETE FROM rag_documents_e5");
    expect(field(loaded.pipeline, "searchDefaults")).toEqual({ vectorMinScore: 0.4 });
  });

  it("test_limits_reach_pipeline_and_indexer", async () => {
    const w = world();
    w.configs.set(1, {
      ...CONFIG,
      index: { ...CONFIG.index, attributeLimits: { maxAttributes: 1 } },
      search: { ...CONFIG.search, filterLimits: { maxConditions: 1 } },
    });
    const { factory, sql } = setup({}, w);
    const { pipeline, indexer } = await factory.load("t1", "help");
    const before = sql.length;

    const condition = { key: "color", op: "equals", type: "string", value: "red" } as const;
    await expect(
      pipeline.search("refund", { language: "en", filter: { and: [condition, condition] } }),
    ).rejects.toThrow(FilterValidationError);
    const attribute = { type: "string", value: "red" } as const;
    await expect(
      indexer.index("faq", "1", [{ content: "x", index: 0, metadata: {} }], "en", {
        attributes: [
          { ...attribute, key: "a" },
          { ...attribute, key: "b" },
        ],
      }),
    ).rejects.toThrow(AttributeValidationError);
    expect(sql).toHaveLength(before);
  });

  it("test_same_segmenter_everywhere", async () => {
    const { factory, created } = setup();
    const { db, indexer, pipeline } = await factory.load("t1", "help");
    const made = created.filter((c) => c.kind === "segmenter");
    expect(made).toHaveLength(1);
    const instance = made[0]?.instance;
    for (const target of [db, indexer, pipeline]) expect(field(target, "segmenter")).toBe(instance);
    expect(created.find((c) => c.kind === "chunker")?.ctx.segmenter).toBe(instance as never);
  });

  it("test_providers_shared_across_tenants", async () => {
    const { factory, count } = setup();
    const a = await factory.load("t1", "help");
    const b = await factory.load("t2", "help");
    expect(count("embedder")).toBe(1);
    expect(count("chunker")).toBe(1);
    expect(field(a.pipeline, "embedder")).toBe(field(b.pipeline, "embedder"));
    expect(a.db).not.toBe(b.db);
    expect(field(a.pipeline, "stopWords")).not.toBe(field(b.pipeline, "stopWords"));
    expect(field(a.pipeline, "synonyms")).not.toBe(field(b.pipeline, "synonyms"));
  });

  it("test_tenant_provider_per_tenant", async () => {
    const seen: string[] = [];
    const base = setup();
    const { factory } = setup({
      txProvider: (tenantId) => {
        seen.push(tenantId);
        return { withConnection: base.tx.withConnection.bind(base.tx) };
      },
    });
    const a = await factory.load("t1", "help");
    const b = await factory.load("t2", "help");
    expect(new Set(seen)).toEqual(new Set(["t1", "t2"]));
    expect(field(a.db, "txProvider")).not.toBe(field(b.db, "txProvider"));
  });

  it("test_unknown_connection_named", async () => {
    const w = world();
    w.configs.set(1, withSearch({ reranker: { type: "flaky", connection: "gpu-9" } }));
    const { factory } = setup({}, w);
    const error = await factory.load("t1", "help").catch((e: Error) => e);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect((error as Error).message).toContain("search.reranker.connection");
    expect((error as Error).message).toContain('"gpu-9"');
    expect((error as Error).message).not.toContain("FAKEKEY");
  });

  it("test_async_connection_source", async () => {
    const { factory, created } = setup({
      connections: async (name) => ({ baseUrl: `http://${name}` }),
    });
    await factory.load("t1", "help");
    expect(created.find((c) => c.kind === "embedder")?.ctx.connection).toEqual({
      baseUrl: "http://gpu",
    });
  });

  it("test_loading_store_needs_version", async () => {
    const w = world();
    w.store.status = "loading";
    const { factory } = setup({}, w);
    await expect(factory.load("t1", "help")).rejects.toThrow(StoreError);
    expect((await factory.load("t1", "help", { version: 1 })).version).toBe(1);
  });

  it("re-reads a cached loading row before refusing the active version", async () => {
    const w = world();
    w.store.status = "loading";
    const { factory } = setup({}, w);
    await factory.load("t1", "help", { version: 1 });
    w.store.status = "ready"; // finalized and activated within the TTL
    expect((await factory.load("t1", "help")).store.status).toBe("ready");
  });

  it("refuses a config of a later schema version", async () => {
    const w = world();
    w.configs.set(1, { ...CONFIG, schemaVersion: 2 } as unknown as PipelineConfig);
    const { factory, created } = setup({}, w);
    await expect(factory.load("t1", "help")).rejects.toThrow("schemaVersion");
    expect(created).toHaveLength(0);
  });

  it("does not let a parse change the cached ref", async () => {
    const registry = {
      get: () => ({
        parse: (o: Record<string, unknown>) => {
          o.added = true;
          return o;
        },
        create: () => ({}),
      }),
    } as unknown as ProviderRegistry;
    const ref: ProviderRef = { type: "x", options: { model: "m" } };
    await buildProviders({ registry }).create("embedder", ref, "p");
    expect(ref.options).toEqual({ model: "m" });
  });

  it("reports a missing config", async () => {
    const { factory } = setup();
    await expect(factory.load("t1", "nope")).rejects.toThrow(ConfigNotFoundError);
    await expect(factory.load("t1", "help", { version: 9 })).rejects.toThrow(ConfigNotFoundError);
  });

  it("test_failed_build_retried", async () => {
    const w = world();
    w.configs.set(1, withSearch({ reranker: { type: "flaky" } }));
    const { factory, failures } = setup({}, w);
    failures.reranker = 1;
    await expect(factory.load("t1", "help")).rejects.toThrow("boom");
    expect((await factory.load("t1", "help")).version).toBe(1);
  });

  it("test_concurrent_load_builds_once", async () => {
    const { factory, count } = setup();
    const [a, b] = await Promise.all([factory.load("t1", "help"), factory.load("t1", "help")]);
    expect(a).toBe(b);
    expect(count("embedder")).toBe(1);
    expect(await factory.load("t1", "help")).toBe(a);
  });

  it("test_ttl_picks_up_activation", async () => {
    const { factory, w } = setup({ cacheTtlMs: 20 });
    const first = await factory.load("t1", "help");
    w.configs.set(2, CONFIG);
    w.active = 2;
    expect((await factory.load("t1", "help")).version).toBe(1);
    await Bun.sleep(40);
    expect((await factory.load("t1", "help")).version).toBe(2);
    w.active = 1;
    await Bun.sleep(40);
    expect((await factory.load("t1", "help")).version).toBe(first.version);
  });

  it("test_superseded_pipeline_dropped", async () => {
    const { factory, w } = setup({ cacheTtlMs: 0 });
    w.configs.set(2, CONFIG);
    w.configs.set(3, CONFIG);
    const draft = await factory.load("t1", "help", { version: 3 });
    const first = await factory.load("t1", "help");
    const other = await factory.load("t2", "help");

    w.active = 2;
    await factory.load("t1", "help");

    expect(await factory.load("t1", "help", { version: 3 })).toBe(draft);
    expect(await factory.load("t2", "help", { version: 1 })).toBe(other);
    const rebuilt = await factory.load("t1", "help", { version: 1 });
    expect(rebuilt).not.toBe(first);
    expect(rebuilt.version).toBe(1);
  });

  it("rebuilds when the store row changes after the TTL", async () => {
    const { factory, w, count } = setup({ cacheTtlMs: 0 });
    await factory.load("t1", "help");
    w.store.providers.embedder = { type: "fake", connection: "gpu", options: { batchSize: 2 } };
    await factory.load("t1", "help");
    expect(count("embedder")).toBe(2);
  });

  it("invalidate clears the active version and stops an in-flight load repopulating", async () => {
    const { factory, w } = setup();
    const inFlight = factory.load("t1", "help");
    factory.invalidate("t1", "help");
    const stale = await inFlight;
    w.configs.set(2, CONFIG);
    w.active = 2;
    const next = await factory.load("t1", "help");
    expect(next.version).toBe(2);
    expect(await factory.load("t1", "help", { version: 1 })).not.toBe(stale);
  });

  it("test_stop_words_normalized", async () => {
    const w = world();
    w.stopWords = [{ language: "en", word: "The" }];
    const { factory } = setup({}, w);
    const { pipeline } = await factory.load("t1", "help");
    const loader = field(pipeline, "stopWords") as {
      load(t: string): Promise<Map<string, Set<string>>>;
    };
    expect([...((await loader.load("t1")).get("en") ?? [])]).toEqual(["THE"]);
  });

  it("keeps raw stop words and warns once for an async normalizer", async () => {
    const w = world();
    w.store.providers.normalizer = { type: "async" };
    w.stopWords = [
      { language: "en", word: "the" },
      { language: "en", word: "a" },
    ];
    const { factory, warnings } = setup({}, w);
    const { pipeline } = await factory.load("t1", "help");
    const loader = field(pipeline, "stopWords") as {
      load(t: string): Promise<Map<string, Set<string>>>;
    };
    expect([...((await loader.load("t1")).get("en") ?? [])]).toEqual(["the", "a"]);
    expect(warnings).toHaveLength(1);
  });

  it("honors stopWords/synonyms false and caller replacements", async () => {
    const w = world();
    w.configs.set(1, withSearch({ stopWords: false }));
    const synonyms = { load: async () => new Map(), invalidate: () => {} };
    const { factory } = setup({ synonyms }, w);
    const { pipeline } = await factory.load("t1", "help");
    expect(field(pipeline, "stopWords")).toBeUndefined();
    expect(field(pipeline, "synonyms")).toBe(synonyms);
  });

  it("uses rag_documents for the default store", async () => {
    const w = world();
    w.store = { ...w.store, name: "default", tableName: "rag_documents" };
    w.configs.set(1, { ...CONFIG, store: "default" });
    const { factory, sql } = setup({}, w);
    const { db } = await factory.load("t1", "help");
    await db.deleteBySource("t1", "article", "1");
    expect(sql.at(-1)).toContain("DELETE FROM rag_documents ");
  });

  it("keys providers by connection name", async () => {
    const { created } = setup();
    expect(created).toHaveLength(0);
    let made = 0;
    const registry = {
      get: () => ({ parse: (o: unknown) => o, create: () => ({ id: ++made }) }),
    } as unknown as ProviderRegistry;
    const build = buildProviders({ registry, connections: (n) => ({ baseUrl: `http://${n}` }) });
    const ref = (connection: string): ProviderRef => ({ type: "x", connection });
    const a = await build.create("embedder", ref("a"), "p");
    expect(await build.create("embedder", ref("a"), "p")).toBe(a);
    expect(await build.create("embedder", ref("b"), "p")).not.toBe(a);
  });

  it("refuses a row written without save() when it builds a pipeline", async () => {
    const w = world();
    w.configs.set(1, {
      ...CONFIG,
      extra: true,
      search: { defaults: { vectorMinScore: 0.4, topK: -5 } },
    } as unknown as PipelineConfig);
    const { factory, created } = setup({}, w);
    const error = await factory.load("t1", "help").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect((error as ConfigValidationError).issues.map((i) => i.path)).toEqual([
      "extra",
      "search.defaults.topK",
    ]);
    expect(created).toHaveLength(0);
  });

  it("passes manageTransaction, cjk and embeddingDimensions to the adapter", async () => {
    const w = world();
    w.features.cjk = true;
    const managed = setup({}, w);
    await (await managed.factory.load("t1", "help")).pipeline.search("refund", { language: "zh" });
    expect(managed.sql).toContain("BEGIN");
    expect(managed.sql.some((q) => q.includes("=%"))).toBe(true);

    const unmanaged = setup({ manageTransaction: false });
    const { pipeline } = await unmanaged.factory.load("t1", "help");
    await pipeline.search("refund", { language: "en" });
    expect(unmanaged.sql).not.toContain("BEGIN");

    const narrow = world();
    narrow.store.dimensions = 4; // the fake embedder returns 3
    const loaded = await setup({}, narrow).factory.load("t1", "help");
    await expect(loaded.pipeline.search("refund", { language: "en" })).rejects.toThrow(
      "dimension mismatch",
    );
  });

  it("keeps store rows apart for per-tenant databases only", async () => {
    const shared = setup();
    await shared.factory.load("t1", "help");
    await shared.factory.load("t2", "help");
    expect(shared.reads("rag_stores")).toBe(1);

    const base = setup();
    const tx = { withConnection: base.tx.withConnection.bind(base.tx) };
    const routed = setup({ txProvider: () => tx });
    await routed.factory.load("t1", "help");
    await routed.factory.load("t2", "help");
    expect(base.reads("rag_stores")).toBe(2);
  });

  it("invalidate() drops providers and store rows", async () => {
    const { factory, count, reads } = setup();
    await factory.load("t1", "help");
    factory.invalidate("t1");
    await factory.load("t1", "help");
    expect(reads("rag_stores")).toBe(2);
    expect(count("embedder")).toBe(1);
    factory.invalidate();
    await factory.load("t1", "help");
    expect(reads("rag_stores")).toBe(3);
    expect(count("embedder")).toBe(2);
  });

  it("shares pending loads of the config and store rows", async () => {
    const { factory, reads } = setup({ cacheTtlMs: 0 });
    await Promise.all([factory.load("t1", "help"), factory.load("t1", "help")]);
    expect(reads("rag_pipeline_configs")).toBe(1);
    expect(reads("rag_stores")).toBe(1);
  });

  it("fresh reads the active version and store row, and refreshes the cache", async () => {
    const { factory, w, reads } = setup();
    const first = await factory.load("t1", "help");
    expect(await factory.load("t1", "help", { fresh: true })).toBe(first); // same store row
    expect(reads("rag_stores")).toBe(2);

    w.configs.set(2, CONFIG); // activated by another process
    w.active = 2;
    expect((await factory.load("t1", "help")).version).toBe(1);
    expect((await factory.load("t1", "help", { fresh: true })).version).toBe(2);
    expect((await factory.load("t1", "help")).version).toBe(2);
  });
});

/** Connections whose first lookup stays pending until `release()`. */
function hangingConnections() {
  let release = () => {};
  let calls = 0;
  const connections = (): Promise<{ baseUrl: string }> | { baseUrl: string } => {
    if (++calls > 1) return { baseUrl: "http://gpu" };
    return new Promise((resolve) => {
      release = () => resolve({ baseUrl: "http://gpu" });
    });
  };
  return { connections, release: () => release() };
}

describe("a hung load", () => {
  it("stops being shared, and its late result does not replace the newer one", async () => {
    const hung = hangingConnections();
    const { factory, count } = setup({ connections: hung.connections, cacheTtlMs: 0 }, world(), {
      pendingMs: 20,
    });
    const stuck = factory.load("t1", "help");
    await Bun.sleep(40);
    const next = await factory.load("t1", "help");
    expect(next.version).toBe(1);
    hung.release();
    expect(await stuck).not.toBe(next);
    expect(await factory.load("t1", "help")).toBe(next);
    expect(count("embedder")).toBe(2);
  });

  /** A factory whose first read of `table` returns its rows only after `release()`. */
  function hangingRead(table: string, w: World) {
    let release = () => {};
    let hung = false;
    const base = setup({}, w);
    const tx: TransactionProvider = {
      withConnection: (fn) =>
        base.tx.withConnection((client) =>
          fn({
            query: async (text, params) => {
              const rows = await client.query(text, params);
              if (!hung && text.includes(`FROM ${table}`)) {
                hung = true;
                await new Promise<void>((resolve) => {
                  release = resolve;
                });
              }
              return rows as never;
            },
          }),
        ),
    };
    const { factory } = setup({ txProvider: tx }, w, { pendingMs: 20 });
    return { factory, release: () => release() };
  }

  it("of an older active version does not drop the newer pipeline", async () => {
    const w = world();
    const { factory, release } = hangingRead("rag_pipeline_configs", w);
    const stuck = factory.load("t1", "help"); // reads version 1, then hangs
    await Bun.sleep(40);
    w.configs.set(2, CONFIG);
    w.active = 2;
    const next = await factory.load("t1", "help");
    expect(next.version).toBe(2);
    release();
    expect((await stuck).version).toBe(1);
    expect(await factory.load("t1", "help")).toBe(next);
  });

  it("with an older store row does not replace the newer pipeline", async () => {
    const w = world();
    const { factory, release } = hangingRead("rag_stores", w);
    const stuck = factory.load("t1", "help");
    await Bun.sleep(40);
    w.store = {
      ...w.store,
      providers: {
        ...w.store.providers,
        embedder: { type: "fake", connection: "gpu", options: {} },
      },
    };
    const next = await factory.load("t1", "help");
    release();
    expect(await stuck).not.toBe(next);
    expect(await factory.load("t1", "help")).toBe(next);
  });
});

describe("connections", () => {
  const registry = new ProviderRegistry();
  registry.register("embedder", "x", { parse: (o) => o, create: () => ({}) as never });

  const fails = async (connection: unknown, source: () => unknown = () => connection) => {
    const build = buildProviders({ registry, connections: source as never });
    const error = await build
      .create("embedder", { type: "x", connection: "gpu" }, "search.reranker")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect((error as ConfigValidationError).issues[0]?.path).toBe("search.reranker.connection");
    return (error as Error).message;
  };

  it("never resolves a name that is not a plain name", async () => {
    let resolved = 0;
    const source = () => {
      resolved++;
      return { baseUrl: "http://gpu" };
    };
    const build = buildProviders({ registry, connections: source });
    for (const name of ["../../prod/db-admin", "a/b", "", ".hidden", "a".repeat(65)]) {
      await expect(build.create("embedder", { type: "x", connection: name }, "p")).rejects.toThrow(
        "p.connection: is not a valid connection name",
      );
    }
    expect(resolved).toBe(0);
  });

  it("accepts a key with a trailing line break, as read from a secret file", async () => {
    const registry = new ProviderRegistry();
    registry.register("embedder", "x", {
      parse: (options) => options,
      create: () => ({ embed: async () => [] }),
    });
    for (const apiKey of ["FAKEKEY-a\n", "FAKEKEY-a\r\n"]) {
      const connections = { gpu: { baseUrl: "https://gpu", apiKey } };
      const build = buildProviders({ registry, connections });
      await expect(
        build.create("embedder", { type: "x", connection: "gpu" }, "p"),
      ).resolves.toBeDefined();
    }
  });

  it("spreads a llama-cpp reranker over baseUrl and replicaUrls", async () => {
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    const keys = new Set<string>();
    globalThis.fetch = (async (
      url: string,
      init: { body: string; headers: Record<string, string> },
    ) => {
      urls.push(url);
      keys.add(init.headers.Authorization);
      const { documents } = JSON.parse(init.body) as { documents: string[] };
      const results = documents.map((d, index) => ({ index, relevance_score: Number(d) }));
      return new Response(JSON.stringify({ results }));
    }) as unknown as typeof fetch;
    try {
      const cpu = { baseUrl: "http://one/v1", replicaUrls: ["http://two/v1"], apiKey: "k" };
      const build = buildProviders({ registry: createDefaultRegistry(), connections: { cpu } });
      const ref = { type: "llama-cpp", connection: "cpu" };
      const reranker = await build.create("reranker", ref, "search.reranker");
      const docs = ["1", "2", "3"].map((content) => ({ content }) as RagResult);
      const out = await reranker.rerank("q", docs, 3);
      expect(out.map((r) => r.content)).toEqual(["3", "2", "1"]);
      expect(urls.sort()).toEqual(["http://one/v1/rerank", "http://two/v1/rerank"]);
      expect([...keys]).toEqual(["Bearer k"]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("refuses replicaUrls that are malformed or that the provider cannot use", async () => {
    const baseUrl = "https://gpu";
    const sparse = Object.assign(new Array(2), { 1: "https://b" });
    for (const replicaUrls of [
      "https://b",
      [7],
      sparse,
      null,
      ["https://b", "http://u:FAKEKEY-p@c"],
    ]) {
      const message = await fails({ baseUrl, replicaUrls });
      expect(message).toContain("replicaUrls must be an array");
      expect(message).not.toContain("FAKEKEY");
    }
    expect(await fails({ baseUrl, replicaUrls: ["https://b"] })).toContain("not supported");
    const build = buildProviders({ registry, connections: { gpu: { baseUrl, replicaUrls: [] } } });
    await expect(
      build.create("embedder", { type: "x", connection: "gpu" }, "p"),
    ).resolves.toBeDefined();
  });

  it("refuses a bad base URL or key without repeating it", async () => {
    for (const baseUrl of [undefined, "gpu:80", "ftp://FAKEKEY-h", "http://u:FAKEKEY-p@gpu"]) {
      const message = await fails({ baseUrl });
      expect(message).toContain("baseUrl");
      expect(message).not.toContain("FAKEKEY");
    }
    for (const apiKey of ["FAKEKEY-a\nb", "\nFAKEKEY-a", "FAKEKEY-\u0100", 7, null]) {
      const message = await fails({ baseUrl: "https://gpu", apiKey });
      expect(message).toContain("apiKey");
      expect(message).not.toContain("FAKEKEY");
    }
  });
});

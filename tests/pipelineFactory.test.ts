import { describe, expect, it } from "bun:test";
import { buildProviders } from "../src/config/buildProviders.js";
import { PipelineFactory, type PipelineFactoryConfig } from "../src/config/PipelineFactory.js";
import { ProviderRegistry } from "../src/config/registry.js";
import type {
  PipelineConfig,
  PipelineConfigVersion,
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

const REAL = process.env.SUPERLITE_REAL === "1";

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

function setup(overrides: Partial<PipelineFactoryConfig> = {}, w: World = world()) {
  const created: Array<{ kind: ProviderKind; ctx: ProviderContext; instance: unknown }> = [];
  const failures = { reranker: 0 };
  const registry = REAL ? new ProviderRegistry() : undefined;
  const defs = new Map<string, unknown>();
  const define = (kind: ProviderKind, type: string, make: (ctx: ProviderContext) => object) => {
    const definition = {
      parse: (o: Record<string, unknown>) => o,
      create: (_o: unknown, ctx: ProviderContext) => {
        const instance = make(ctx);
        created.push({ kind, ctx, instance });
        return instance;
      },
    };
    defs.set(`${kind}:${type}`, definition);
    // biome-ignore lint/suspicious/noExplicitAny: fake definitions stand in for every kind
    registry?.register(kind, type, definition as any);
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

  const delegates: PipelineFactoryConfig["delegates"] = REAL
    ? undefined
    : {
        configs: {
          get: async (tenantId, name, version): Promise<PipelineConfigVersion | null> => {
            const v = version ?? w.active;
            const config = w.configs.get(v);
            if (!config || name !== "help") return null;
            return { tenantId, name, version: v, config, active: true, createdAt: new Date() };
          },
        },
        readStore: async (_c, name) => (name === w.store.name ? structuredClone(w.store) : null),
        readFeatures: async () => w.features,
      };

  const fakeRegistry = {
    get: (kind: ProviderKind, type: string) => defs.get(`${kind}:${type}`),
  } as unknown as ProviderRegistry;

  const warnings: string[] = [];
  const factory = new PipelineFactory({
    registry: registry ?? fakeRegistry,
    connections: { gpu: { baseUrl: "http://gpu", apiKey: "secret-key" } },
    txProvider: tx,
    logger: { info: () => {}, warn: (_o, msg) => warnings.push(msg) },
    delegates,
    ...overrides,
  });
  const count = (kind: ProviderKind) => created.filter((c) => c.kind === kind).length;
  return { factory, w, created, count, warnings, failures, tx, sql };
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
    expect((error as Error).message).not.toContain("secret-key");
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
    const build = buildProviders({ registry, connections: (n) => ({ baseUrl: n }) });
    const ref = (connection: string): ProviderRef => ({ type: "x", connection });
    const a = await build.create("embedder", ref("a"), "p");
    expect(await build.create("embedder", ref("a"), "p")).toBe(a);
    expect(await build.create("embedder", ref("b"), "p")).not.toBe(a);
  });
});

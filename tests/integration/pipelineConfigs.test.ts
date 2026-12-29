/**
 * Stored pipeline configs end to end against a REAL Postgres, through the public API only:
 * stores, versioned configs, PipelineFactory, indexing and search.
 *
 * Migrations and stores run as a non-superuser "setup" role; configs, indexing and search as an
 * "app" role. Both are NOSUPERUSER NOBYPASSRLS. Embedder and reranker are deterministic fakes
 * registered in a ProviderRegistry: no HTTP. Every database and role is dropped afterwards.
 *
 * Gated by PG_INTEGRATION=1, with the custom image up (examples/docker-compose.yml).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import {
  ConfigNotFoundError,
  createDefaultRegistry,
  PipelineConfigStore,
  PipelineFactory,
  type PipelineFactoryConfig,
  PostgresRagDatabase,
  type ProviderRegistry,
  RagIndexer,
  type RagResult,
  ragMigrate,
  type SqlClient,
  StoreManager,
  type TransactionProvider,
} from "../../src/index.js";
import {
  createTestDb,
  databaseUrl,
  dropTestDb,
  explain,
  pickCaptured,
  RUN_INTEGRATION,
  SQL_DIR,
  type TestDb,
  usedIndexes,
  uuid,
} from "./pgHarness.js";

const RUN = `${process.pid}_${Date.now().toString(36)}`;
const SETUP = `rag_pc_setup_${RUN}`;
const APP = `rag_pc_app_${RUN}`;
const PASSWORD = "configs_test_pw";
const TENANT_A = uuid(1);
const TENANT_B = uuid(2);
const TTL_MS = 50;
const CONNECTIONS = {
  first: { baseUrl: "http://first.invalid" },
  second: { baseUrl: "http://second.invalid" },
};

const expired = () => Bun.sleep(TTL_MS * 3);

/** Every text a fake embedder saw, with the connection and size it was built with. */
const embedded: Array<{ baseUrl: string; dimensions: number; text: string }> = [];

/** Bag-of-words vector: texts sharing words are close, and the same text is always the same. */
function vectorFor(text: string, dimensions: number): number[] {
  const v = new Array<number>(dimensions).fill(0);
  v[0] = 0.01;
  for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
    let h = 0;
    for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % dimensions] += 1;
  }
  return v;
}

function fakeRegistry(): ProviderRegistry {
  const registry = createDefaultRegistry();
  registry.register("embedder", "fake", {
    parse(options) {
      const { model, dimensions, batchSize, ...rest } = options;
      const unknown = Object.keys(rest)[0];
      if (unknown) throw new Error(`unknown option "${unknown}"`);
      return { model: String(model), dimensions: Number(dimensions), batchSize };
    },
    create(options, ctx) {
      const { dimensions } = options as { dimensions: number };
      const embed = (text: string) => {
        embedded.push({ baseUrl: ctx.connection?.baseUrl ?? "", dimensions, text });
        return vectorFor(text, dimensions);
      };
      return {
        embedQuery: async (text: string) => embed(text),
        embedDocuments: async (texts: string[]) => texts.map(embed),
      };
    },
    dataOptions: ["model", "dimensions"],
    requiresConnection: true,
  });
  // Puts results containing `prefer` first.
  registry.register("reranker", "fake", {
    parse: (options) => ({ prefer: String(options.prefer) }),
    create(options) {
      const { prefer } = options as { prefer: string };
      const score = (r: RagResult) => (r.content.includes(prefer) ? 0.9 : 0.1);
      return {
        rerank: async (_query: string, results: RagResult[], topN: number) =>
          results
            .map((r) => ({ ...r, score: score(r) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, topN),
      };
    },
  });
  return registry;
}

const registry = fakeRegistry();

const embedder = (dimensions: number, extra: Record<string, unknown> = {}) => ({
  type: "fake",
  connection: "first",
  options: { model: `model-${dimensions}`, dimensions, ...extra },
});

function config(store: string, defaults: Record<string, unknown> = {}, prefer?: string) {
  return {
    schemaVersion: 1,
    store,
    index: { chunker: { type: "built-in" } },
    search: {
      ...(prefer && { reranker: { type: "fake", options: { prefer } } }),
      defaults: {
        language: "en",
        vectorMinScore: -1,
        keywordMinScore: 0.1,
        ...(prefer && { rerank: true, rerankCandidates: 10 }),
        ...defaults,
      },
    },
  };
}

interface Session {
  sql: postgres.Sql;
  tx: TransactionProvider;
  captured: Array<{ text: string; params: unknown[] }>;
}

interface Db {
  admin: TestDb;
  name: string;
  sessions: Session[];
  setup: Session;
  /** Connections as `role`, optionally with app.current_tenant_id set for the whole session. */
  as(role: string, tenant?: string): Session;
}

const databases: Db[] = [];

function session(sql: postgres.Sql): Session {
  const captured: Session["captured"] = [];
  const tx: TransactionProvider = {
    async withConnection<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
      const reserved = await sql.reserve();
      try {
        return await fn({
          async query<R>(text: string, params: unknown[]): Promise<R[]> {
            captured.push({ text, params });
            return (await reserved.unsafe(text, params as postgres.MaybeRow[])) as unknown as R[];
          },
        });
      } finally {
        reserved.release();
      }
    },
  };
  return { sql, tx, captured };
}

/** A migrated database whose app role can use the shared tables. */
async function createDb(label: string, features: { rls?: boolean } = {}): Promise<Db> {
  const name = `rag_pc_${label}_${RUN}`;
  const admin = await createTestDb(name);
  const sessions: Session[] = [];
  const as: Db["as"] = (role, tenant) => {
    const url = new URL(databaseUrl(name));
    url.username = role;
    url.password = PASSWORD;
    const s = session(
      postgres(url.toString(), {
        max: 8,
        onnotice: () => {},
        ...(tenant && { connection: { "app.current_tenant_id": tenant } }),
      }),
    );
    sessions.push(s);
    return s;
  };
  const db = { admin, name, sessions, as } as Db;
  databases.push(db);
  for (const ext of ["vector", "pg_trgm"]) {
    await admin.sql.unsafe(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
  }
  await admin.sql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${SETUP}`);
  await admin.sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${APP}`);
  db.setup = as(SETUP);
  await ragMigrate(db.setup.tx, { sqlDir: SQL_DIR, ...features });
  // StoreManager grants the store tables; the shared tables are granted with the migrations.
  await db.setup.sql.unsafe(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON rag_pipeline_configs, rag_stop_words, rag_synonyms,
       rag_metadata_registry TO ${APP}`,
  );
  return db;
}

const manager = (db: Db) => new StoreManager({ txProvider: db.setup.tx, registry, grantTo: [APP] });

const factory = (
  txProvider: PipelineFactoryConfig["txProvider"],
  extra: Partial<PipelineFactoryConfig> = {},
) =>
  new PipelineFactory({
    registry,
    connections: CONNECTIONS,
    txProvider,
    cacheTtlMs: TTL_MS,
    ...extra,
  });

const contents = (results: RagResult[]) => results.map((r) => r.content);

const DOCS = [
  "solar panels convert sunlight into power",
  "solar lanterns light the garden path",
  "solar calculators need no battery",
];

describe.skipIf(!RUN_INTEGRATION)("stored pipeline configs on real Postgres", () => {
  let roleAdmin: postgres.Sql;

  beforeAll(async () => {
    roleAdmin = postgres(databaseUrl(), { max: 1 });
    for (const role of [SETUP, APP]) {
      await roleAdmin.unsafe(
        `CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS`,
      );
    }
  });

  afterAll(async () => {
    for (const db of databases) {
      for (const s of db.sessions) await s.sql.end();
      await dropTestDb(db.admin, db.name);
    }
    for (const role of [SETUP, APP]) await roleAdmin.unsafe(`DROP ROLE IF EXISTS ${role}`);
    await roleAdmin.end();
  }, 60_000);

  describe("one database, two embedding models", () => {
    let db: Db;
    let app: Session;
    let stores: StoreManager;
    let configs: PipelineConfigStore;
    let pipelines: PipelineFactory;

    const count = async (table: string) =>
      Number((await db.admin.sql.unsafe(`SELECT count(*) AS n FROM ${table}`))[0].n);

    beforeAll(async () => {
      db = await createDb("main");
      app = db.as(APP);
      stores = manager(db);
      configs = new PipelineConfigStore({ txProvider: app.tx, registry });
      pipelines = factory(app.tx);
    }, 60_000);

    test("test_adopt_default_store", async () => {
      // Rows written the pre-config way, before the default store exists.
      const legacy = new RagIndexer({
        tenantId: TENANT_A,
        db: new PostgresRagDatabase(db.setup.tx),
        embedder: {
          embedQuery: async (t) => vectorFor(t, 384),
          embedDocuments: async (texts) => texts.map((t) => vectorFor(t, 384)),
        },
      });
      await legacy.index("doc", uuid(10), [{ content: "legacy umbrella warranty", metadata: {} }]);

      expect(await stores.adopt({ dimensions: 384, embedder: embedder(384) })).toMatchObject({
        name: "default",
        tableName: "rag_documents",
        status: "ready",
      });
      expect(await configs.save(TENANT_A, "legacy", config("default"))).toBe(1);
      await configs.activate(TENANT_A, "legacy", 1);

      const loaded = await pipelines.load(TENANT_A, "legacy");
      expect(contents(await loaded.pipeline.search("umbrella warranty"))).toEqual([
        "legacy umbrella warranty",
      ]);
      await loaded.indexer.indexText("doc", uuid(11), "raincoat care guide", { language: "en" });
      expect(await count("rag_documents")).toBe(2);
    });

    test("create, save, load the draft, index, finalize, activate, search", async () => {
      await stores.create({ name: "wide", dimensions: 1024, embedder: embedder(1024) });
      expect(await configs.save(TENANT_A, "wide", config("wide"))).toBe(1);

      await expect(pipelines.load(TENANT_A, "wide")).rejects.toThrow(ConfigNotFoundError);
      await expect(configs.activate(TENANT_A, "wide", 1)).rejects.toThrow("is still loading");

      const draft = await pipelines.load(TENANT_A, "wide", { version: 1 });
      expect(draft.store.status).toBe("loading");
      for (const [i, text] of DOCS.entries()) {
        expect(await draft.indexer.indexText("doc", uuid(20 + i), text, { language: "en" })).toBe(
          1,
        );
      }
      await stores.finalize("wide");
      await configs.activate(TENANT_A, "wide", 1);

      const live = await pipelines.load(TENANT_A, "wide");
      expect(live).toMatchObject({ version: 1, store: { status: "ready", dimensions: 1024 } });
      const found = await live.pipeline.search("solar panels sunlight");
      expect(found[0]?.content).toBe(DOCS[0]);
      expect(found.length).toBe(3);
      expect(embedded.at(-1)).toMatchObject({ dimensions: 1024, baseUrl: "http://first.invalid" });
    });

    test("concurrent saves get separate versions when the default is repeatable read", async () => {
      const txProvider: TransactionProvider = {
        withConnection: (fn) =>
          app.tx.withConnection(async (client) => {
            const setDefault = (level: string) =>
              client.query(`SET default_transaction_isolation = '${level}'`, []);
            await setDefault("repeatable read");
            try {
              return await fn(client);
            } finally {
              await setDefault("read committed");
            }
          }),
      };
      const store = new PipelineConfigStore({ txProvider, registry });
      const saves = Array.from({ length: 4 }, () =>
        store.save(TENANT_A, "concurrent", config("wide")),
      );
      expect((await Promise.all(saves)).sort()).toEqual([1, 2, 3, 4]);
    });

    test("test_two_dimensions_one_tenant", async () => {
      const small = await pipelines.load(TENANT_A, "legacy");
      const wide = await pipelines.load(TENANT_A, "wide");
      const fromSmall = contents(await small.pipeline.search("solar umbrella"));
      const fromWide = contents(await wide.pipeline.search("solar umbrella"));
      expect(fromSmall.sort()).toEqual(["legacy umbrella warranty", "raincoat care guide"]);
      expect(fromWide.sort()).toEqual([...DOCS].sort());
      expect(await count("rag_documents")).toBe(2);
      expect(await count("rag_documents_wide")).toBe(3);
    });

    test("two configs share a store; saved defaults apply and a call option wins", async () => {
      await configs.save(TENANT_A, "one", config("wide", { topK: 1 }));
      await configs.activate(TENANT_A, "one", 1);
      const one = await pipelines.load(TENANT_A, "one");
      const all = await pipelines.load(TENANT_A, "wide");

      expect(contents(await one.pipeline.search("solar panels sunlight"))).toEqual([DOCS[0]]);
      expect(await all.pipeline.search("solar panels sunlight")).toHaveLength(3);
      expect(await one.pipeline.search("solar panels sunlight", { topK: 2 })).toHaveLength(2);

      await configs.save(TENANT_A, "typed", config("wide", { sourceTypes: ["faq"] }));
      await configs.activate(TENANT_A, "typed", 1);
      const typed = await pipelines.load(TENANT_A, "typed");
      expect(await typed.pipeline.search("solar")).toEqual([]);
      expect(await typed.pipeline.search("solar", { sourceTypes: ["doc"] })).toHaveLength(3);
    });

    test("test_activate_and_roll_back", async () => {
      const top = async () => {
        const { pipeline, version } = await pipelines.load(TENANT_A, "wide");
        return { version, top: (await pipeline.search("solar panels sunlight"))[0]?.content };
      };
      expect(await top()).toEqual({ version: 1, top: DOCS[0] });

      const v2 = await configs.save(TENANT_A, "wide", config("wide", { topK: 1 }, "lanterns"));
      expect(v2).toBe(2);
      // Saving alone changes nothing.
      expect(await top()).toEqual({ version: 1, top: DOCS[0] });

      await configs.activate(TENANT_A, "wide", v2);
      await expired();
      expect(await top()).toEqual({ version: 2, top: DOCS[1] });

      await configs.activate(TENANT_A, "wide", 1);
      await expired();
      expect(await top()).toEqual({ version: 1, top: DOCS[0] });
      expect((await configs.list(TENANT_A)).filter((v) => v.name === "wide")).toMatchObject([
        { version: 1, active: true },
        { version: 2, active: false },
      ]);
    });

    test("simultaneous save and activate", async () => {
      const versions = await Promise.all(
        Array.from({ length: 6 }, () => configs.save(TENANT_A, "race", config("wide"))),
      );
      expect([...versions].sort()).toEqual([1, 2, 3, 4, 5, 6]);

      for (let i = 0; i < 5; i++) {
        await Promise.all([
          configs.activate(TENANT_A, "race", 2),
          configs.activate(TENANT_A, "race", 5),
        ]);
        const active = (await configs.list(TENANT_A)).filter((v) => v.name === "race" && v.active);
        expect(active.length).toBe(1);
        expect([2, 5]).toContain(active[0]?.version);
      }
    });

    test("update(): a connection change is picked up, a data option change is refused", async () => {
      const query = async () => {
        const { pipeline } = await pipelines.load(TENANT_A, "wide");
        await pipeline.search("solar");
        return embedded.at(-1)?.baseUrl;
      };
      expect(await query()).toBe("http://first.invalid");

      await expect(
        stores.update("wide", { embedder: embedder(1024, { model: "other" }) }),
      ).rejects.toThrow("cannot change embedder options model");
      await stores.update("wide", {
        embedder: { ...embedder(1024, { batchSize: 4 }), connection: "second" },
      });
      await expired();
      expect(await query()).toBe("http://second.invalid");
    });

    test("misspelled names are reported by name", async () => {
      const bad = (over: Record<string, unknown>) =>
        configs.save(TENANT_A, "bad", { ...config("wide"), ...over });
      await expect(bad({ store: "wyde" })).rejects.toThrow('"wyde"');
      await expect(bad({ indx: {} })).rejects.toThrow("indx: unknown key");
      await expect(bad({ index: { chunker: { type: "bilt-in" } } })).rejects.toThrow('"bilt-in"');

      await configs.save(TENANT_A, "lost", {
        ...config("wide"),
        search: {
          reranker: { type: "tei", connection: "thrid" },
          defaults: { vectorMinScore: 0 },
        },
      });
      await expect(pipelines.load(TENANT_A, "lost", { version: 1 })).rejects.toThrow('"thrid"');
      expect((await configs.list(TENANT_A)).filter((v) => v.name === "bad")).toEqual([]);
    });

    test("test_store_legs_use_own_indexes", async () => {
      const { pipeline } = await pipelines.load(TENANT_A, "wide");
      app.captured.length = 0;
      await pipeline.search("solar");

      const hidden = ["tenant", "source", "source_created", "tenant_created"].map(
        (suffix) => `rs_wide_${suffix}`,
      );
      for (const [marker, index] of [
        ["embedding <=>", "rs_wide_embedding_ivfflat"],
        ["<% content_normalized", "rs_wide_content_normalized_trgm"],
        ["content_tsvector @@", "rs_wide_content_fts"],
      ]) {
        const query = pickCaptured(app.captured, (t) => t.includes(marker));
        // EXPLAIN as the superuser: hiding indexes needs ownership.
        const plan = await explain(db.admin.sql, query.text, query.params, hidden);
        expect(usedIndexes(plan)).toContain(index);
      }
    });
  });

  describe("two tenants under RLS", () => {
    const sessions = new Map<string, Session>();

    test("test_config_rls", async () => {
      const db = await createDb("rls", { rls: true });
      await manager(db).create({ name: "shared", dimensions: 64, embedder: embedder(64) });

      const tenantSession = (tenant: string) => {
        let s = sessions.get(tenant);
        if (!s) {
          s = db.as(APP, tenant);
          sessions.set(tenant, s);
        }
        return s;
      };
      const txProvider = (tenant: string) => tenantSession(tenant).tx;
      const configs = new PipelineConfigStore({ txProvider, registry });
      const pipelines = factory(txProvider);
      const tenants = [
        [TENANT_A, "alpha solar roof"],
        [TENANT_B, "beta solar farm"],
      ];

      // Same config name and store for both: versions are per tenant.
      for (const [tenant, text] of tenants) {
        expect(await configs.save(tenant, "main", config("shared"))).toBe(1);
        const draft = await pipelines.load(tenant, "main", { version: 1 });
        await draft.indexer.indexText("doc", uuid(1), text, { language: "en" });
      }
      await manager(db).finalize("shared");

      for (const [tenant, text] of tenants) {
        await configs.activate(tenant, "main", 1);
        const { pipeline } = await pipelines.load(tenant, "main");
        expect(contents(await pipeline.search("solar"))).toEqual([text]);
        expect((await configs.list(tenant)).map((v) => v.tenantId)).toEqual([tenant]);
      }

      // Tenant B's connection cannot see A's configs or rows, even asking for A by id.
      const b = tenantSession(TENANT_B);
      const asB = new PipelineConfigStore({ txProvider: b.tx, registry });
      expect(await asB.get(TENANT_A, "main")).toBeNull();
      expect(await asB.list(TENANT_A)).toEqual([]);
      await expect(asB.activate(TENANT_A, "main", 1)).rejects.toThrow(ConfigNotFoundError);
      await expect(asB.save(TENANT_A, "planted", config("shared"))).rejects.toThrow(
        "row-level security",
      );
      for (const table of ["rag_pipeline_configs", "rag_documents_shared"]) {
        const rows = await b.sql.unsafe(`SELECT tenant_id FROM ${table}`);
        expect(rows.map((r) => r.tenant_id)).toEqual([TENANT_B]);
        // No tenant set: nothing, also for the table owner.
        expect((await db.setup.sql.unsafe(`SELECT 1 FROM ${table}`)).length).toBe(0);
      }
    }, 60_000);
  });
});

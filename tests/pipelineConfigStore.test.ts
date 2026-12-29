import { beforeEach, describe, expect, it } from "bun:test";
import { PipelineConfigStore } from "../src/config/PipelineConfigStore.js";
import { createDefaultRegistry } from "../src/config/registry.js";
import type { StoreFeatures, StoreRecord } from "../src/config/types.js";
import { ConfigNotFoundError, ConfigValidationError, StoreError } from "../src/errors.js";
import type { SqlClient, TransactionProvider } from "../src/interfaces.js";

const state: {
  stores: Record<string, "loading" | "ready">;
  features: StoreFeatures;
  segmenter?: boolean;
} = {
  stores: {},
  features: { rls: false, forceRls: false, cjk: false, bm25: false, vectorchord: false },
};

function record(name: string): StoreRecord | null {
  const status = state.stores[name];
  if (!status) return null;
  return {
    name,
    tableName: `rag_documents_${name}`,
    dimensions: 384,
    providers: {
      embedder: { type: "openai-compatible" },
      ...(state.segmenter ? { segmenter: { type: "intl" } } : {}),
    },
    status,
    schemaVersion: 1,
  };
}

const valid = {
  schemaVersion: 1,
  store: "e5",
  index: { chunker: { type: "built-in" } },
  search: { defaults: { vectorMinScore: 0.4 } },
};
const bm25 = { ...valid, database: { fts: { type: "bm25" } } };

interface Row {
  tenant_id: string;
  name: string;
  version: number;
  store: string;
  config: unknown;
  active: boolean;
  created_at: string;
}

/** In-memory rag_pipeline_configs; `asString` returns JSONB as text like some drivers. */
function fakeDb(opts: { asString?: boolean } = {}) {
  const rows: Row[] = [];
  const log: Array<{ sql: string; params: unknown[] }> = [];
  const out = (r: Row) => ({
    ...r,
    config: opts.asString ? JSON.stringify(r.config) : r.config,
  });
  const client: SqlClient = {
    // biome-ignore lint/suspicious/noExplicitAny: test fake
    query: async (sql: string, params: unknown[]): Promise<any[]> => {
      log.push({ sql, params });
      const [tenant, name, third] = params as [string, string, number];
      const mine = rows.filter((r) => r.tenant_id === tenant && r.name === name);
      if (sql.includes("relrowsecurity")) return [state.features];
      if (sql.includes("FROM rag_stores")) {
        const s = record(params[0] as string);
        if (!s) return [];
        return [
          {
            name: s.name,
            table_name: s.tableName,
            dimensions: s.dimensions,
            config: s.providers,
            status: s.status,
            schema_version: s.schemaVersion,
          },
        ];
      }
      if (!sql.includes("rag_pipeline_configs")) return [];
      if (sql.includes("MAX(version)")) {
        return [{ version: Math.max(0, ...mine.map((r) => r.version)) + 1 }];
      }
      if (sql.startsWith("INSERT")) {
        const [t, n, version, store, config] = params as [string, string, number, string, string];
        rows.push({
          tenant_id: t,
          name: n,
          version,
          store,
          config: JSON.parse(config),
          active: false,
          created_at: "2026-12-27T00:00:00.000Z",
        });
        return [];
      }
      if (sql.startsWith("UPDATE")) {
        if (sql.includes("active = false")) for (const r of mine) r.active = false;
        else for (const r of mine) if (r.version === third) r.active = true;
        return [];
      }
      if (sql.includes("version = $3")) return mine.filter((r) => r.version === third).map(out);
      if (sql.includes("AND active")) return mine.filter((r) => r.active).map(out);
      return rows.filter((r) => r.tenant_id === tenant).map(out);
    },
  };
  const provider: TransactionProvider = { withConnection: (fn) => fn(client) };
  return { rows, log, client, provider };
}

const registry = createDefaultRegistry();
registry.register("reranker", "needs-segmenter", {
  parse: (o) => o,
  create: () => ({}) as never,
  check: (_o, { segmenter }) => {
    if (!segmenter) throw new Error('option "model" needs a store with a segmenter');
  },
  requiresFeature: "cjk",
});
const make = (db: ReturnType<typeof fakeDb>) =>
  new PipelineConfigStore({ txProvider: db.provider, registry });

beforeEach(() => {
  state.segmenter = false;
  state.stores = { e5: "ready" };
  state.features = { rls: false, forceRls: false, cjk: false, bm25: false, vectorchord: false };
});

describe("PipelineConfigStore", () => {
  it("test_unknown_store_refused: save rejects with StoreError before any INSERT", async () => {
    const db = fakeDb();
    state.stores = {};
    await expect(make(db).save("t", "help-center", valid)).rejects.toThrow(StoreError);
    expect(db.log.some((q) => q.sql.startsWith("INSERT"))).toBe(false);
    expect(db.log.at(-1)?.sql).toBe("ROLLBACK");
  });

  it("test_chunk_size_with_segmenter_rejected", async () => {
    const chunkSize = {
      ...valid,
      index: { chunker: { type: "built-in", options: { chunkSize: 500 } } },
    };
    const db = fakeDb();
    const store = make(db);
    expect(await store.save("t", "a", chunkSize)).toBe(1);
    state.segmenter = true;
    const error = await store.save("t", "a", chunkSize).catch((e) => e);
    expect(error).toBeInstanceOf(ConfigValidationError);
    expect(error.issues).toEqual([
      {
        path: "index.chunker.options.chunkSize",
        message: 'cannot be used when the store has a segmenter; use "tokenLimit"',
      },
    ]);
    expect(db.rows).toHaveLength(1);
  });

  it("save assigns version 1 then 2, under the config lock, with JSONB bound as text", async () => {
    const db = fakeDb();
    const store = make(db);
    expect(await store.save("t", "help-center", valid)).toBe(1);
    expect(db.log.map((q) => q.sql)[0]).toBe("BEGIN");
    expect(db.log[1].sql).toBe("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    expect(db.log[2]).toEqual({
      sql: "SELECT pg_advisory_xact_lock(hashtext($1))",
      params: ["pg-hybrid-rag:config:t:help-center"],
    });
    const insert = db.log.find((q) => q.sql.startsWith("INSERT"));
    expect(insert?.sql).toContain("$5::text::jsonb");
    expect(await store.save("t", "help-center", valid)).toBe(2);
  });

  it("get returns null when missing, the active version by default, or the given one", async () => {
    const db = fakeDb();
    const store = make(db);
    expect(await store.get("t", "missing")).toBeNull();
    await store.save("t", "a", valid);
    await store.save("t", "a", valid);
    expect(await store.get("t", "a")).toBeNull();
    await store.activate("t", "a", 1);
    expect((await store.get("t", "a"))?.version).toBe(1);
    expect(await store.get("t", "a", 2)).toEqual({
      tenantId: "t",
      name: "a",
      version: 2,
      config: valid as never,
      active: false,
      createdAt: new Date("2026-12-27T00:00:00.000Z"),
    });
    expect(await store.get("t", "a", 3)).toBeNull();
  });

  it("test_deactivate_before_activate: one locked transaction", async () => {
    const db = fakeDb();
    const store = make(db);
    await store.save("t", "a", valid);
    db.log.length = 0;
    await store.activate("t", "a", 1);
    const sql = db.log.map((q) => q.sql);
    const off = sql.findIndex((s) => s.includes("active = false"));
    const on = sql.findIndex((s) => s.includes("active = true"));
    expect(sql[0]).toBe("BEGIN");
    expect(sql[1]).toBe("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    expect(sql[2]).toContain("pg_advisory_xact_lock");
    expect(off).toBeGreaterThan(2);
    expect(on).toBeGreaterThan(off);
    expect(sql.at(-1)).toBe("COMMIT");
  });

  it("test_activate_loading_store_refused", async () => {
    const db = fakeDb();
    const store = make(db);
    state.stores = { e5: "loading" };
    await store.save("t", "a", valid);
    await expect(store.activate("t", "a", 1)).rejects.toThrow('Store "e5": is still loading');
    expect(db.log.some((q) => q.sql.startsWith("UPDATE"))).toBe(false);
  });

  it("test_activate_bm25_missing_refused, and allowed once the feature exists", async () => {
    const db = fakeDb();
    const store = make(db);
    await store.save("t", "a", bm25);
    await expect(store.activate("t", "a", 1)).rejects.toThrow(StoreError);
    expect(db.log.some((q) => q.sql.startsWith("UPDATE"))).toBe(false);
    state.features = { ...state.features, bm25: true };
    await store.activate("t", "a", 1);
    expect(db.rows[0]?.active).toBe(true);
  });

  it("activate of a missing version throws ConfigNotFoundError", async () => {
    const db = fakeDb();
    await expect(make(db).activate("t", "a", 9)).rejects.toThrow(ConfigNotFoundError);
  });

  it("test_jsonb_string_row: a config read as a JSON string is parsed", async () => {
    const db = fakeDb({ asString: true });
    const store = make(db);
    await store.save("t", "a", bm25);
    expect((await store.get("t", "a", 1))?.config).toEqual(bm25 as never);
    expect((await store.list("t"))[0]?.config).toEqual(bm25 as never);
    await expect(store.activate("t", "a", 1)).rejects.toThrow(/bm25/);
  });

  it("uses the tenant's provider, filters by tenant_id, and honors manageTransaction: false", async () => {
    const db = fakeDb();
    const tenants: string[] = [];
    const store = new PipelineConfigStore({
      txProvider: (tenantId) => {
        tenants.push(tenantId);
        return db.provider;
      },
      registry,
      manageTransaction: false,
    });
    await store.save("t1", "a", valid);
    await store.activate("t1", "a", 1);
    await store.get("t1", "a");
    expect(await store.list("t2")).toEqual([]);
    expect(tenants).toEqual(["t1", "t1", "t1", "t2"]);
    expect(db.log.some((q) => q.sql === "BEGIN")).toBe(false);
    for (const q of db.log.filter((q) => q.sql.includes("rag_pipeline_configs"))) {
      expect(q.sql).toContain("tenant_id");
      expect(q.params[0]).toMatch(/^t[12]$/);
    }
  });

  it("activate refuses a stored config that cannot load, before any UPDATE", async () => {
    const db = fakeDb();
    const store = make(db);
    const bad = [
      { ...valid, index: { chunker: { type: "not-registered" } } },
      { ...valid, schemaVersion: 2 },
      { ...valid, index: { chunker: { type: "built-in", options: { chunkSize: 500 } } } },
    ];
    for (const [i, config] of bad.entries()) {
      // Written without save().
      db.rows.push({
        tenant_id: "t",
        name: "a",
        version: i + 1,
        store: "e5",
        config,
        active: false,
        created_at: "2026-12-27T00:00:00.000Z",
      });
    }
    state.segmenter = true; // makes version 3 break the chunker's rule
    for (const version of [1, 2, 3]) {
      await expect(store.activate("t", "a", version)).rejects.toThrow(ConfigValidationError);
    }
    expect(db.log.some((q) => q.sql.startsWith("UPDATE"))).toBe(false);
  });

  it("applies a custom provider's check and requiresFeature", async () => {
    const custom = { ...valid, search: { ...valid.search, reranker: { type: "needs-segmenter" } } };
    const db = fakeDb();
    const store = make(db);
    const error = await store.save("t", "a", custom).catch((e: unknown) => e);
    expect((error as ConfigValidationError).issues).toEqual([
      {
        path: "search.reranker.options",
        message: 'option "model" needs a store with a segmenter',
      },
    ]);
    state.segmenter = true;
    await store.save("t", "a", custom);
    await expect(store.activate("t", "a", 1)).rejects.toThrow('needs the "cjk" feature');
    state.features = { ...state.features, cjk: true };
    await store.activate("t", "a", 1);
    expect(db.rows[0]?.active).toBe(true);
  });
});

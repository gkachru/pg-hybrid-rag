import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StoreFeatures } from "../src/config/types.js";
import type { SqlClient, TransactionProvider } from "../src/interfaces.js";
import { ragMigrate } from "../src/migrate.js";
import { buildRlsDdl, buildStoresRlsDdl } from "../src/stores/storeDdl.js";
import { syncStores, type WithConnection } from "../src/stores/syncStores.js";

const none: StoreFeatures = {
  rls: false,
  forceRls: false,
  cjk: false,
  bm25: false,
  vectorchord: false,
};
let features = none;

// Fake for T13 by default; SUPERLITE_REAL=1 runs the real module.
if (process.env.SUPERLITE_REAL !== "1") {
  const rows = { ...(await import("../src/stores/storeRows.js")) };
  mock.module("../src/stores/storeRows.js", () => ({
    ...rows,
    readFeatures: async () => features,
  }));
  afterAll(() => {
    mock.module("../src/stores/storeRows.js", () => rows);
  });
}

beforeEach(() => {
  features = none;
});

interface Store {
  name: string;
  status: "loading" | "ready";
  schema_version: number;
}

/** What the catalog reports for every store table. */
interface Catalog {
  rls?: boolean;
  forced?: boolean;
  policy?: boolean;
  indexes?: string[];
}

const SHARED_TABLES = ["rag_pipeline_configs", "rag_stores"];
const SHARED_DONE: Catalog = { rls: true, forced: true, policy: true };

function fakeDb(
  stores: Store[] | null,
  failOn?: string,
  catalog: Catalog = {},
  shared: Record<string, Catalog> = {},
  onLock?: (key: string) => void,
) {
  const log: Array<{ sql: string; params: unknown[] }> = [];
  const client: SqlClient = {
    // biome-ignore lint/suspicious/noExplicitAny: test fake
    query: async (sql: string, params: unknown[]): Promise<any[]> => {
      log.push({ sql, params });
      if (failOn && sql.includes(failOn)) throw new Error("boom");
      if (sql.includes("to_regclass('rag_stores')")) {
        return [{ reg: stores === null ? null : "rag_stores" }];
      }
      if (sql.includes("pg_advisory_xact_lock")) onLock?.(params[0] as string);
      if (sql.includes("FROM pg_class c WHERE c.oid = to_regclass($1)")) {
        const table = params[0] as string;
        const state = SHARED_TABLES.includes(table) ? (shared[table] ?? SHARED_DONE) : catalog;
        const { rls = false, forced = false, policy = false } = state;
        return [{ rls, forced, policy }];
      }
      if (sql.includes("FROM pg_index")) {
        return (catalog.indexes ?? []).map((name) => ({ name }));
      }
      // Real T13 readFeatures (SUPERLITE_REAL=1).
      if (sql.includes("relrowsecurity")) {
        return [{ ...features, force_rls: features.forceRls }];
      }
      if (sql.startsWith("SELECT name FROM rag_stores")) {
        return (stores ?? []).map(({ name }) => ({ name }));
      }
      if (sql.startsWith("SELECT status, schema_version FROM rag_stores")) {
        return (stores ?? []).filter((s) => s.name === params[0]);
      }
      if (sql.startsWith("UPDATE rag_stores")) {
        const store = stores?.find((s) => s.name === params[0]);
        if (store) store.schema_version = params[1] as number;
      }
      return [];
    },
  };
  const withConn: WithConnection = (fn) => fn(client);
  return { log, client, withConn, sql: () => log.map((q) => q.sql) };
}

const ready = (name: string): Store => ({ name, status: "ready", schema_version: 1 });

/** The indexes a finalized store table has before any optional feature. */
const tableIndexes = (name: string, method: "ivfflat" | "vchordrq") => [
  `rag_documents_${name}_pkey`,
  ...[
    "tenant",
    "content_fts",
    "content_normalized_trgm",
    "source",
    "attributes",
    "source_created",
    "tenant_created",
    `embedding_${method}`,
  ].map((suffix) => `rs_${name}_${suffix}`),
];

describe("syncStores", () => {
  it("test_skips_without_rag_stores: to_regclass null runs nothing else", async () => {
    const db = fakeDb(null);
    await syncStores(db.withConn, true);
    expect(db.log).toHaveLength(1);
  });

  it("test_rls_reaches_every_store, before any other feature", async () => {
    features = { ...none, rls: true, forceRls: true, cjk: true };
    const db = fakeDb([ready("a"), { ...ready("b"), status: "loading" }]);
    await syncStores(db.withConn, true);
    const sql = db.sql();
    for (const name of ["a", "b"]) {
      expect(sql).toContain(`ALTER TABLE rag_documents_${name} ENABLE ROW LEVEL SECURITY`);
      expect(sql).toContain(`ALTER TABLE rag_documents_${name} FORCE ROW LEVEL SECURITY`);
    }
    const lastRls = sql.findLastIndex((s) => s.includes("ROW LEVEL SECURITY"));
    expect(lastRls).toBeLessThan(sql.findIndex((s) => s.includes("gin_bigm_ops")));
  });

  it("RLS reaches every store even when a later feature fails", async () => {
    features = { ...none, rls: true, cjk: true };
    const db = fakeDb([ready("a"), ready("b")], "gin_bigm_ops");
    await expect(syncStores(db.withConn, true)).rejects.toThrow("boom");
    expect(db.sql()).toContain("ALTER TABLE rag_documents_b ENABLE ROW LEVEL SECURITY");
  });

  it("test_default_store_skipped", async () => {
    features = { ...none, rls: true, vectorchord: true };
    const db = fakeDb([ready("default")]);
    await syncStores(db.withConn, true, [{ version: 2, statements: () => ["SELECT 'up'"] }]);
    expect(db.sql().some((s) => /^(ALTER|CREATE|DROP|SELECT 'up'|UPDATE)/.test(s))).toBe(false);
  });

  it("test_upgrades_run_in_order_and_bump_version", async () => {
    const stores = [ready("a"), { ...ready("b"), schema_version: 2 }];
    const db = fakeDb(stores);
    const upgrades = [3, 2, 1].map((version) => ({
      version,
      statements: (t: { table: string }) => [`ALTER TABLE ${t.table} ADD COLUMN v${version} int`],
    }));
    await syncStores(db.withConn, true, upgrades);
    expect(db.sql().filter((s) => s.startsWith("ALTER"))).toEqual([
      "ALTER TABLE rag_documents_a ADD COLUMN v2 int",
      "ALTER TABLE rag_documents_a ADD COLUMN v3 int",
      "ALTER TABLE rag_documents_b ADD COLUMN v3 int",
    ]);
    expect(stores.map((s) => s.schema_version)).toEqual([3, 3]);
  });

  it("test_failure_propagates: the store's transaction is rolled back", async () => {
    features = { ...none, cjk: true };
    const db = fakeDb([ready("a"), ready("b")], "gin_bigm_ops");
    await expect(syncStores(db.withConn, true)).rejects.toThrow("boom");
    expect(db.sql().at(-1)).toBe("ROLLBACK");
    expect(db.sql().some((s) => s.includes("rag_documents_b"))).toBe(false);
  });

  it("swaps ivfflat for vchordrq on a ready store only", async () => {
    features = { ...none, vectorchord: true };
    const db = fakeDb([ready("a"), { ...ready("b"), status: "loading" }], undefined, {
      indexes: ["rs_a_embedding_ivfflat"],
    });
    await syncStores(db.withConn, true);
    const sql = db.sql();
    const create = sql.findIndex((s) => s.includes("rs_a_embedding_vchordrq"));
    expect(sql[create]).toContain("USING vchordrq");
    expect(sql.indexOf("DROP INDEX IF EXISTS rs_a_embedding_ivfflat")).toBeGreaterThan(create);
    expect(sql.some((s) => s.includes("rs_b_embedding"))).toBe(false);
  });

  const bm25 = ["en", "es", "fr", "de", "it", "pt", "ro", "simple"];

  it("test_no_ddl_when_in_sync", async () => {
    features = { rls: true, forceRls: true, cjk: true, bm25: true, vectorchord: true };
    const probe = fakeDb([ready("a")]);
    await syncStores(probe.withConn, true);
    const created = probe.sql().flatMap((s) => s.match(/IF NOT EXISTS (\S+)/)?.[1] ?? []);
    expect(created.length).toBeGreaterThan(bm25.length);
    const db = fakeDb([ready("a")], undefined, {
      rls: true,
      forced: true,
      policy: true,
      indexes: [...tableIndexes("a", "vchordrq"), ...created],
    });
    await syncStores(db.withConn, true);
    expect(db.sql().filter((s) => /^(ALTER|CREATE|DROP|UPDATE)/.test(s))).toEqual([]);
  });

  it("test_ivfflat_store_keeps_its_index", async () => {
    const db = fakeDb([ready("a")], undefined, { indexes: tableIndexes("a", "ivfflat") });
    await syncStores(db.withConn, true);
    expect(db.sql().filter((s) => /^(ALTER|CREATE|DROP|UPDATE)/.test(s))).toEqual([]);
  });

  it("test_missing_policy_restored", async () => {
    features = { ...none, rls: true, forceRls: true };
    const db = fakeDb([ready("a")], undefined, { rls: true, forced: true, policy: false });
    await syncStores(db.withConn, true);
    expect(db.sql().some((s) => s.startsWith("CREATE POLICY rag_documents_a_"))).toBe(true);
    expect(db.sql().some((s) => s.includes("DISABLE") || s.includes("NO FORCE"))).toBe(false);
  });

  it("restores a BM25 index missing from the middle of the set", async () => {
    features = { ...none, bm25: true };
    const db = fakeDb([ready("a")], undefined, {
      indexes: bm25.filter((code) => code !== "fr").map((code) => `rs_a_bm25_${code}`),
    });
    await syncStores(db.withConn, true);
    const created = db.sql().filter((s) => s.startsWith("CREATE"));
    expect(created).toHaveLength(1);
    expect(created[0]).toContain("rs_a_bm25_fr ");
  });

  it("looks up indexes on the store's own table", async () => {
    features = { ...none, cjk: true };
    const db = fakeDb([ready("a")]);
    await syncStores(db.withConn, true);
    const lookup = db.log.find((q) => q.sql.includes("FROM pg_index"));
    expect(lookup?.sql).toContain("i.indrelid = to_regclass($1)");
    expect(lookup?.params).toEqual(["rag_documents_a"]);
  });

  it("lists the stores after waiting for the lock create() shares", async () => {
    const db = fakeDb([ready("a")]);
    await syncStores(db.withConn, true);
    const list = db.sql().findIndex((s) => s.startsWith("SELECT name FROM rag_stores"));
    // Read after the locking transaction: under repeatable read its snapshot predates the lock
    expect(db.sql().slice(list - 3, list)).toEqual([
      "BEGIN",
      "SELECT pg_advisory_xact_lock(hashtext($1))",
      "COMMIT",
    ]);
    expect(db.log[list - 2]?.params).toEqual(["pg-hybrid-rag:stores"]);
  });

  it("RLS reaches the other stores when one table cannot be isolated", async () => {
    features = { ...none, rls: true };
    const db = fakeDb(
      [ready("a"), ready("b")],
      "ALTER TABLE rag_documents_a ENABLE ROW LEVEL SECURITY",
    );
    await expect(syncStores(db.withConn, true)).rejects.toThrow("boom");
    expect(db.sql()).toContain("ALTER TABLE rag_documents_b ENABLE ROW LEVEL SECURITY");
  });

  it("issues only the missing statements", async () => {
    features = { ...none, rls: true, forceRls: true, cjk: true };
    const db = fakeDb([ready("a")], undefined, { rls: true, policy: true });
    await syncStores(db.withConn, true);
    const ddl = db.sql().filter((s) => /^(ALTER|CREATE|DROP)/.test(s));
    expect(ddl).toHaveLength(2);
    expect(ddl[0]).toBe("ALTER TABLE rag_documents_a FORCE ROW LEVEL SECURITY");
    expect(ddl[1]).toContain("rs_a_content_bigm");
  });

  it("takes no store's lock when nothing is pending", async () => {
    features = { ...none, rls: true, forceRls: true };
    const locks: string[] = [];
    const db = fakeDb([ready("a")], undefined, SHARED_DONE, {}, (key) => locks.push(key));
    await syncStores(db.withConn, true);
    expect(locks).toEqual(["pg-hybrid-rag:stores"]);
  });

  it("checks again under the store's lock", async () => {
    features = { ...none, cjk: true };
    const catalog: Catalog = { indexes: [] };
    // Whoever held the lock before us built the index
    const db = fakeDb([ready("a")], undefined, catalog, {}, (key) => {
      if (key === "pg-hybrid-rag:store:a") catalog.indexes = ["rs_a_content_bigm"];
    });
    await syncStores(db.withConn, true);
    expect(db.sql().filter((s) => /^(ALTER|CREATE|DROP|UPDATE)/.test(s))).toEqual([]);
  });

  it("isolates the shared tables, even without stores", async () => {
    features = { ...none, rls: true };
    const missing = { rag_pipeline_configs: {}, rag_stores: {} };
    const db = fakeDb([], undefined, {}, missing);
    await syncStores(db.withConn, true);
    const ddl = db.sql().filter((s) => /^(ALTER|CREATE|DROP)/.test(s));
    expect(ddl).toEqual([...buildRlsDdl("rag_pipeline_configs", true), ...buildStoresRlsDdl()]);
  });

  it("leaves the shared tables alone without RLS on rag_documents", async () => {
    const db = fakeDb([], undefined, {}, { rag_pipeline_configs: {}, rag_stores: {} });
    await syncStores(db.withConn, true);
    expect(db.sql().filter((s) => /^(ALTER|CREATE|DROP)/.test(s))).toEqual([]);
  });

  it("isolates the stores when a shared table cannot be", async () => {
    features = { ...none, rls: true };
    const db = fakeDb([ready("a")], "ALTER TABLE rag_stores ENABLE", {}, { rag_stores: {} });
    await expect(syncStores(db.withConn, true)).rejects.toThrow("boom");
    expect(db.sql()).toContain("ALTER TABLE rag_documents_a ENABLE ROW LEVEL SECURITY");
  });

  it("uses one transaction per store, and none when not transactional", async () => {
    features = { ...none, cjk: true };
    const stores = [ready("a"), ready("b")];
    const tx = fakeDb(stores);
    await syncStores(tx.withConn, true);
    // one to list the stores, one per store
    expect(tx.sql().filter((s) => s === "BEGIN")).toHaveLength(3);
    expect(tx.sql().filter((s) => s === "COMMIT")).toHaveLength(3);
    const bare = fakeDb(stores);
    await syncStores(bare.withConn, false);
    expect(bare.sql().some((s) => /^(BEGIN|SET TRANSACTION)/.test(s))).toBe(false);
  });
});

describe("ragMigrate store sync", () => {
  async function run(file: string) {
    const dir = mkdtempSync(join(tmpdir(), "pg-hybrid-rag-sync-"));
    try {
      writeFileSync(join(dir, file), "SELECT 1;");
      features = { ...none, rls: true };
      const db = fakeDb([ready("a")]);
      const provider: TransactionProvider = { withConnection: (fn) => fn(db.client) };
      await ragMigrate(provider, { sqlDir: dir });
      return db.sql();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("syncs stores after the migrations when 025 is present", async () => {
    const sql = await run("025_pipeline_configs.sql");
    expect(sql.indexOf("SELECT 1")).toBeLessThan(
      sql.indexOf("ALTER TABLE rag_documents_a ENABLE ROW LEVEL SECURITY"),
    );
  });

  it("isolates the stores even when a later migration fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pg-hybrid-rag-sync-"));
    try {
      writeFileSync(join(dir, "025_pipeline_configs.sql"), "SELECT 1;");
      writeFileSync(join(dir, "027_broken.sql"), "SELECT broken;");
      features = { ...none, rls: true };
      const db = fakeDb([ready("a")], "SELECT broken");
      const provider: TransactionProvider = { withConnection: (fn) => fn(db.client) };
      await expect(ragMigrate(provider, { sqlDir: dir })).rejects.toThrow("boom");
      expect(db.sql()).toContain("ALTER TABLE rag_documents_a ENABLE ROW LEVEL SECURITY");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not look for stores with a sqlDir that predates them", async () => {
    const sql = await run("001_old.sql");
    expect(sql.some((s) => s.includes("rag_stores"))).toBe(false);
  });
});

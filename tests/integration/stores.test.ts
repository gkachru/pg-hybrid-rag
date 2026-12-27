/**
 * Stores against a REAL Postgres: layout parity with rag_documents, StoreManager transactions and
 * locks, roles and RLS, store sync in ragMigrate, and search through a store's table.
 *
 * Every database and role here is created with a unique name and dropped afterwards. The
 * superuser only creates databases, extensions and roles; migrations and stores run as a
 * non-superuser "setup" role and reads and writes as a second "app" role, both NOBYPASSRLS, so the
 * RLS assertions mean something. Vectors are random: no embedding API.
 *
 * Gated by PG_INTEGRATION=1, with the custom image up (examples/docker-compose.yml).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";
import { PipelineConfigStore } from "../../src/config/PipelineConfigStore.js";
import { PipelineFactory } from "../../src/config/PipelineFactory.js";
import { createDefaultRegistry } from "../../src/config/registry.js";
import {
  Bm25Fts,
  type HybridSearchParams,
  PostgresRagDatabase,
  ragMigrate,
  type SqlClient,
  type TransactionProvider,
} from "../../src/index.js";
import { StoreManager } from "../../src/stores/StoreManager.js";
import { readFeatures, readStore } from "../../src/stores/storeRows.js";
import {
  createTestDb,
  DIM,
  databaseUrl,
  dropTestDb,
  explain,
  pickCaptured,
  RUN_INTEGRATION,
  randomVector,
  SQL_DIR,
  type TestDb,
  usedIndexes,
  uuid,
} from "./pgHarness.js";

const RUN = `${process.pid}_${Date.now().toString(36)}`;
const SETUP = `rag_st_setup_${RUN}`;
const APP = `rag_st_app_${RUN}`;
const PASSWORD = "stores_test_pw";
const TENANT_A = uuid(1);
const TENANT_B = uuid(2);

const ALL_FEATURES = { rls: true, cjk: true, bm25: true, vectorchord: true };
const EMBEDDER = {
  type: "openai-compatible",
  connection: "main",
  options: { model: "test-model", queryPrefix: "", documentPrefix: "" },
};
const DEF = { dimensions: DIM, embedder: EMBEDDER };

interface Session {
  sql: postgres.Sql;
  tx: TransactionProvider;
  captured: Array<{ text: string; params: unknown[] }>;
}

interface Db {
  name: string;
  admin: TestDb;
  sessions: Session[];
  /** Connections as `role`, optionally with app.current_tenant_id or other settings. */
  as(role: string, tenant?: string, settings?: Record<string, string>): Session;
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

async function createDb(label: string): Promise<Db> {
  const name = `rag_st_${label}_${RUN}`;
  const admin = await createTestDb(name);
  const db: Db = {
    name,
    admin,
    sessions: [],
    as(role, tenant, settings = {}) {
      const url = new URL(databaseUrl(name));
      url.username = role;
      url.password = PASSWORD;
      const sql = postgres(url.toString(), {
        max: 8,
        onnotice: () => {},
        connection: { ...settings, ...(tenant && { "app.current_tenant_id": tenant }) },
      });
      const s = session(sql);
      db.sessions.push(s);
      return s;
    },
  };
  databases.push(db);
  for (const ext of ["vector", "pg_trgm", "pg_bigm", "vchord", "pg_textsearch"]) {
    await admin.sql.unsafe(`CREATE EXTENSION IF NOT EXISTS ${ext} CASCADE`);
  }
  await admin.sql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${SETUP}`);
  await admin.sql.unsafe(`GRANT USAGE ON SCHEMA public TO ${APP}`);
  return db;
}

function manager(s: Session, grantTo: string[] = [APP]): StoreManager {
  return new StoreManager({ txProvider: s.tx, registry: createDefaultRegistry(), grantTo });
}

function migrate(s: Session, features: Record<string, boolean> = {}): Promise<void> {
  return ragMigrate(s.tx, { sqlDir: SQL_DIR, ...features });
}

/** Whether RLS is enabled and forced on a table, and its policies. */
async function rlsState(db: Db, table: string) {
  const [rls] = await db.admin.sql.unsafe(
    "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = to_regclass($1)",
    [table],
  );
  const policies = await db.admin.sql.unsafe(
    "SELECT polname, polcmd FROM pg_policy WHERE polrelid = to_regclass($1) ORDER BY polname",
    [table],
  );
  return { ...rls, policies: policies.map((p) => [p.polname, p.polcmd]) };
}

const exists = async (db: Db, relation: string): Promise<boolean> => {
  const [row] = await db.admin.sql.unsafe("SELECT to_regclass($1) IS NOT NULL AS found", [
    relation,
  ]);
  return row.found === true;
};

/**
 * Everything that defines a documents table's behavior, with a store's names mapped back to the
 * rag_documents ones.
 */
async function layout(db: Db, table: string, indexPrefix = "idx_rag_") {
  const rows = async (text: string) => [...(await db.admin.sql.unsafe(text, [table]))];
  const raw = {
    columns: await rows(`SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type,
        a.attnotnull, pg_get_expr(d.adbin, d.adrelid) AS default
      FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attname`),
    indexes: await rows(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1 ORDER BY indexname`,
    ),
    constraints: await rows(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = to_regclass($1) ORDER BY conname`),
    triggers: await rows(`SELECT pg_get_triggerdef(oid) AS def, tgenabled FROM pg_trigger
      WHERE tgrelid = to_regclass($1) AND NOT tgisinternal ORDER BY tgname`),
    policies: await rows(`SELECT polname, polcmd, polpermissive, polroles::text AS roles,
        pg_get_expr(polqual, polrelid) AS using, pg_get_expr(polwithcheck, polrelid) AS check
      FROM pg_policy WHERE polrelid = to_regclass($1) ORDER BY polname`),
    rls: await rows(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = to_regclass($1)`,
    ),
  };
  const mapped = JSON.stringify(raw)
    .replaceAll(table, "rag_documents")
    .replaceAll(indexPrefix, "idx_rag_");
  const out = JSON.parse(mapped) as typeof raw;
  out.indexes.sort((a, b) => String(a.indexname).localeCompare(String(b.indexname)));
  return out;
}

const WORDS = [
  "wireless headphones with long battery life",
  "kitchen blender for smoothies",
  "leather office chair with armrests",
  "mountain bicycle with disc brakes",
  "ceramic coffee mug set",
  "cotton bed sheets in blue",
];

function chunks(contents: string[], language = "en", seed = 1) {
  return contents.map((content, i) => ({
    sourceType: "doc",
    sourceId: uuid(seed * 1000 + i),
    chunkIndex: "0",
    content,
    contentNormalized: content,
    language,
    embedding: randomVector(seed * 100 + i),
    metadata: "{}",
  }));
}

function params(over: Partial<HybridSearchParams> = {}): HybridSearchParams {
  return {
    tenantId: TENANT_A,
    embeddingStr: `[${randomVector(100).join(",")}]`,
    query: "wireless headphones",
    synonymLookup: new Map(),
    language: "en",
    candidateLimit: 10,
    vectorMinScore: -1,
    keywordMinScore: 0.3,
    ...over,
  };
}

const storeDb = (s: Session, name: string, fts?: Bm25Fts, cjk = false) =>
  new PostgresRagDatabase(s.tx, {
    table: `rag_documents_${name}`,
    indexPrefix: `rs_${name}_`,
    embeddingDimensions: DIM,
    cjk,
    ...(fts && { fts }),
  });

describe.skipIf(!RUN_INTEGRATION)("stores on real Postgres", () => {
  let roleAdmin: postgres.Sql;
  const sqlDirs: string[] = [];

  /** A directory with the migrations up to `last`. */
  function migrationsUpTo(last: number): string {
    const dir = mkdtempSync(join(tmpdir(), "rag_st_sql_"));
    sqlDirs.push(dir);
    for (const file of readdirSync(SQL_DIR)) {
      if (file.endsWith(".sql") && Number(file.slice(0, 3)) <= last) {
        copyFileSync(join(SQL_DIR, file), join(dir, file));
      }
    }
    return dir;
  }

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
    for (const dir of sqlDirs) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  describe("plain database", () => {
    let db: Db;
    let setup: Session;
    let stores: StoreManager;

    beforeAll(async () => {
      db = await createDb("plain");
      setup = db.as(SETUP);
      await migrate(setup);
      stores = manager(setup);
    }, 60_000);

    test("neither test role can bypass RLS", async () => {
      const rows = await roleAdmin.unsafe(
        "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ($1, $2)",
        [SETUP, APP],
      );
      expect([...rows]).toEqual([
        { rolsuper: false, rolbypassrls: false },
        { rolsuper: false, rolbypassrls: false },
      ]);
    });

    test("test_layout_parity: plain", async () => {
      await stores.create({ name: "parity", ...DEF });
      await stores.finalize("parity", { allowEmpty: true });
      expect(await layout(db, "rag_documents_parity", "rs_parity_")).toEqual(
        await layout(db, "rag_documents"),
      );
    });

    test("catalog lookups: no features, and a store row round-trips", async () => {
      const created = await stores.create({ name: "row", ...DEF });
      await setup.tx.withConnection(async (client) => {
        expect(await readFeatures(client)).toEqual({
          rls: false,
          forceRls: false,
          cjk: false,
          bm25: false,
          vectorchord: false,
        });
        expect(await readStore(client, "row")).toEqual(created);
        expect(await readStore(client, "missing")).toBeNull();
      });
      expect(created).toMatchObject({
        tableName: "rag_documents_row",
        dimensions: DIM,
        status: "loading",
        providers: { embedder: EMBEDDER },
      });
    });

    test("adopt checks the column's dimensions and repeats", async () => {
      await expect(stores.adopt({ ...DEF, dimensions: DIM + 1 })).rejects.toThrow("do not match");
      const adopted = await stores.adopt(DEF);
      expect(adopted).toMatchObject({ name: "default", status: "ready", dimensions: DIM });
      expect(await stores.adopt(DEF)).toEqual(adopted);
    });

    test("test_concurrent_create", async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => stores.create({ name: "race", ...DEF })),
      );
      for (const result of results) expect(result).toEqual(results[0]);
      const rows = await db.admin.sql.unsafe("SELECT name FROM rag_stores WHERE name = 'race'");
      expect(rows.length).toBe(1);
      await expect(stores.create({ name: "race", ...DEF, dimensions: 8 })).rejects.toThrow(
        "different definition",
      );
    });

    test("concurrent create() where repeatable read is the default", async () => {
      const strict = db.as(SETUP, undefined, { default_transaction_isolation: "repeatable read" });
      const results = await Promise.all(
        Array.from({ length: 6 }, () => manager(strict).create({ name: "race_rr", ...DEF })),
      );
      for (const result of results) expect(result).toEqual(results[0]);
    });

    test("finalize raises maintenance_work_mem and lifts statement_timeout, for itself only", async () => {
      // Shorter than the index build
      const impatient = db.as(SETUP, undefined, { statement_timeout: "300" });
      await stores.create({ name: "wide", ...DEF, dimensions: 1536 });
      await setup.sql.unsafe(
        `INSERT INTO rag_documents_wide (tenant_id, source_type, content, embedding)
         SELECT $1, 'doc', 'row ' || i,
           (SELECT array_agg(random() + (i + d) * 0) FROM generate_series(1, 1536) d)::vector
         FROM generate_series(1, 10500) i`,
        [TENANT_A],
      );
      const settings = async (client: SqlClient) => [
        (await client.query("SHOW maintenance_work_mem", []))[0],
        (await client.query("SHOW statement_timeout", []))[0],
      ];
      await impatient.tx.withConnection(async (client) => {
        const before = await settings(client);
        expect(before).toEqual([{ maintenance_work_mem: "64MB" }, { statement_timeout: "300ms" }]);
        const same: TransactionProvider = { withConnection: (fn) => fn(client) };
        const own = new StoreManager({ txProvider: same, registry: createDefaultRegistry() });
        expect((await own.finalize("wide")).status).toBe("ready");
        expect(await settings(client)).toEqual(before);
      });
      expect(await exists(db, "rs_wide_embedding_ivfflat")).toBe(true);
    }, 180_000);

    test("finalize by a role that does not own the table says so", async () => {
      await stores.create({ name: "owned", ...DEF });
      await storeDb(setup, "owned").insertChunks(TENANT_A, chunks(WORDS));
      await expect(manager(db.as(APP), []).finalize("owned")).rejects.toThrow("does not own");
    });

    test("test_failed_create_leaves_nothing", async () => {
      // The GRANT fails after the table, indexes and trigger were created.
      const failing = manager(setup, [`rag_st_missing_${RUN}`]);
      await expect(failing.create({ name: "broken", ...DEF })).rejects.toThrow("does not exist");
      expect(await exists(db, "rag_documents_broken")).toBe(false);
      expect(await exists(db, "rs_broken_tenant")).toBe(false);
      expect(await stores.get("broken")).toBeNull();
      // The name is free afterwards: the lock and transaction were released.
      expect((await stores.create({ name: "broken", ...DEF })).status).toBe("loading");
    });

    test("a table without a rag_stores row is refused", async () => {
      await setup.sql.unsafe("CREATE TABLE rag_documents_orphan (id int)");
      await expect(stores.create({ name: "orphan", ...DEF })).rejects.toThrow(
        "without a rag_stores row",
      );
    });

    test("finalize builds ivfflat with the requested lists, once", async () => {
      await stores.create({ name: "ivf", ...DEF });
      await expect(stores.finalize("ivf")).rejects.toThrow("table is empty");
      await storeDb(setup, "ivf").insertChunks(TENANT_A, chunks(WORDS));
      expect((await stores.finalize("ivf", { lists: 7 })).status).toBe("ready");
      const [index] = await db.admin.sql.unsafe(
        "SELECT indexdef FROM pg_indexes WHERE indexname = 'rs_ivf_embedding_ivfflat'",
      );
      expect(index.indexdef).toContain("USING ivfflat");
      expect(index.indexdef).toContain("lists='7'");
      expect((await stores.finalize("ivf")).status).toBe("ready");
      expect((await stores.get("ivf"))?.status).toBe("ready");
    });

    test("test_separate_setup_role", async () => {
      await stores.create({ name: "roles", ...DEF });
      const app = db.as(APP);

      await expect(app.sql.unsafe("CREATE TABLE app_table (id int)")).rejects.toThrow(
        "permission denied",
      );
      await expect(manager(app, []).create({ name: "byapp", ...DEF })).rejects.toThrow(
        "permission denied",
      );

      const rag = storeDb(app, "roles");
      await rag.replaceSource(TENANT_A, "doc", uuid(1000), chunks([WORDS[0]]));
      await rag.replaceSource(TENANT_A, "doc", uuid(1000), chunks([WORDS[0]]));
      const found = await rag.hybridSearch(params());
      expect(found.vectorRows.length).toBe(1);
      expect(found.keywordRows.length).toBe(1);
      expect(found.ftsRows.length).toBe(1);
      expect((await manager(app, []).get("roles"))?.tableName).toBe("rag_documents_roles");
      await rag.deleteBySource(TENANT_A, "doc", uuid(1000));
      expect((await rag.hybridSearch(params())).vectorRows).toEqual([]);
      // rag_stores is read-only for the app role.
      await expect(app.sql.unsafe("DELETE FROM rag_stores")).rejects.toThrow("permission denied");
    });
  });

  describe("every feature on", () => {
    let db: Db;
    let setup: Session;
    let stores: StoreManager;

    beforeAll(async () => {
      db = await createDb("all");
      setup = db.as(SETUP);
      await migrate(setup, ALL_FEATURES);
      stores = manager(setup);
    }, 60_000);

    test("test_layout_parity: every feature", async () => {
      await setup.tx.withConnection(async (client) => {
        expect(await readFeatures(client)).toEqual({
          rls: true,
          forceRls: true,
          cjk: true,
          bm25: true,
          vectorchord: true,
        });
      });
      await stores.create({ name: "parity", ...DEF });
      await stores.finalize("parity", { allowEmpty: true });
      const reference = await layout(db, "rag_documents");
      expect(reference.indexes.map((i) => i.indexname)).toContain("idx_rag_embedding_vchordrq");
      expect(await layout(db, "rag_documents_parity", "rs_parity_")).toEqual(reference);
    });

    test("test_rls_isolation", async () => {
      await stores.create({ name: "iso", ...DEF });
      const a = storeDb(db.as(APP, TENANT_A), "iso", new Bm25Fts(), true);
      const bSession = db.as(APP, TENANT_B);
      await a.insertChunks(TENANT_A, chunks(WORDS));

      expect((await a.hybridSearch(params())).vectorRows.length).toBe(WORDS.length);
      // Tenant B asking for tenant A's rows gets none, in every leg.
      const stolen = await storeDb(bSession, "iso", new Bm25Fts(), true).hybridSearch(params());
      expect(stolen).toEqual({ vectorRows: [], keywordRows: [], ftsRows: [] });
      await expect(
        storeDb(bSession, "iso", new Bm25Fts()).insertChunks(TENANT_A, chunks([WORDS[0]])),
      ).rejects.toThrow("row-level security");

      const count = async (s: Session) =>
        Number((await s.sql.unsafe("SELECT count(*) AS n FROM rag_documents_iso"))[0].n);
      expect(await count(bSession)).toBe(0);
      expect(await count(db.as(APP))).toBe(0);
      // FORCE: the table owner is bound too.
      expect(await count(setup)).toBe(0);
    });

    test("test_finalize_under_forced_rls", async () => {
      await stores.create({ name: "forced", ...DEF });
      await expect(stores.finalize("forced")).rejects.toThrow("table is empty");
      const rag = storeDb(db.as(APP, TENANT_A), "forced", new Bm25Fts());
      await rag.insertChunks(TENANT_A, chunks(WORDS));
      // The setup session has no tenant, so it sees no rows; finalize must still succeed.
      expect((await stores.finalize("forced")).status).toBe("ready");
      expect(await exists(db, "rs_forced_embedding_vchordrq")).toBe(true);
      expect(await exists(db, "rs_forced_embedding_ivfflat")).toBe(false);
    });

    test("finalize leaves no GIN pending list behind a bulk load", async () => {
      await stores.create({ name: "bulk", ...DEF });
      // Autovacuum would flush the lists too, and hide a finalize() that does not
      await setup.sql.unsafe("ALTER TABLE rag_documents_bulk SET (autovacuum_enabled = false)");
      const rag = storeDb(db.as(APP, TENANT_A), "bulk", new Bm25Fts(), true);
      const texts = Array.from({ length: 1000 }, (_, i) => `${WORDS[i % WORDS.length]} ${i}`);
      await rag.insertChunks(TENANT_A, chunks(texts, "en", 4));
      const cjk = texts.map((_, i) => `无线耳机电池续航很长 ${i}`);
      await rag.insertChunks(TENANT_A, chunks(cjk, "zh", 6));
      await stores.finalize("bulk");

      // Pages each index still had to flush
      const left = await setup.sql.unsafe(
        `SELECT c.relname, gin_clean_pending_list(i.indexrelid)::int AS pages
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am a ON a.oid = c.relam
         WHERE i.indrelid = to_regclass('rag_documents_bulk') AND a.amname = 'gin'
         ORDER BY c.relname`,
      );
      expect([...left]).toEqual(
        ["attributes", "content_bigm", "content_fts", "content_normalized_trgm"].map((suffix) => ({
          relname: `rs_bulk_${suffix}`,
          pages: 0,
        })),
      );
    }, 60_000);

    test("search uses the store's table and indexes (BM25, vector, CJK)", async () => {
      await stores.create({ name: "find", ...DEF });
      const app = db.as(APP, TENANT_A);
      const rag = storeDb(app, "find", new Bm25Fts(), true);
      await rag.insertChunks(TENANT_A, chunks(WORDS));
      await rag.insertChunks(TENANT_A, chunks(["无线耳机电池续航很长", "厨房搅拌机价格"], "zh", 2));
      await rag.insertChunks(TENANT_A, chunks(["zylophone percussion instrument"], "xx", 3));
      await stores.finalize("find");
      app.captured.length = 0;

      const en = await rag.hybridSearch(params({ languages: ["en"] }));
      expect(en.vectorRows.length).toBeGreaterThan(0);
      expect(en.keywordRows[0]?.content).toBe(WORDS[0]);
      expect(en.ftsRows.map((r) => r.content)).toEqual([WORDS[0]]);

      const hidden = ["tenant", "source", "source_created", "tenant_created"].map(
        (suffix) => `rs_find_${suffix}`,
      );
      for (const [marker, index] of [
        ["to_bm25query", "rs_find_bm25_en"],
        ["embedding <=>", "rs_find_embedding_vchordrq"],
      ]) {
        const query = pickCaptured(app.captured, (t) => t.includes(marker));
        // EXPLAIN as the superuser: hiding indexes needs ownership.
        const plan = await explain(db.admin.sql, query.text, query.params, hidden);
        expect(usedIndexes(plan)).toContain(index);
      }

      const zh = await rag.hybridSearch(params({ language: "zh", query: "无线耳机" }));
      expect(zh.keywordRows[0]?.content).toBe("无线耳机电池续航很长");
      // A language in no BM25 group goes to the catch-all index.
      const other = await rag.hybridSearch(params({ language: "xx", query: "zylophone" }));
      expect(other.ftsRows.map((r) => r.content)).toEqual(["zylophone percussion instrument"]);
      // Nothing was written to or read from the default table.
      const [row] = await db.admin.sql.unsafe("SELECT count(*) AS n FROM rag_documents");
      expect(Number(row.n)).toBe(0);
    });
  });

  describe("features enabled after the stores exist", () => {
    let db: Db;
    let setup: Session;
    let stores: StoreManager;

    beforeAll(async () => {
      db = await createDb("later");
      setup = db.as(SETUP);
      await migrate(setup);
      stores = manager(setup);
      await stores.create({ name: "loading", ...DEF });
      await stores.create({ name: "ready", ...DEF });
      await storeDb(setup, "ready").insertChunks(TENANT_A, chunks(WORDS));
      await stores.finalize("ready");
      await migrate(setup, ALL_FEATURES);
    }, 60_000);

    test("test_rls_enabled_later", async () => {
      const count = async (tenant?: string) => {
        const [row] = await db
          .as(APP, tenant)
          .sql.unsafe("SELECT count(*) AS n FROM rag_documents_ready");
        return Number(row.n);
      };
      expect(await count(TENANT_A)).toBe(WORDS.length);
      expect(await count(TENANT_B)).toBe(0);
      expect(await count()).toBe(0);
    });

    test("ragMigrate brings ready and loading stores to the new layout", async () => {
      const reference = await layout(db, "rag_documents");
      expect(await layout(db, "rag_documents_ready", "rs_ready_")).toEqual(reference);
      // A loading store gets no vector index until finalize().
      const withoutVector = {
        ...reference,
        indexes: reference.indexes.filter((i) => !String(i.indexname).includes("embedding")),
      };
      expect(await layout(db, "rag_documents_loading", "rs_loading_")).toEqual(withoutVector);
    });

    test("a second ragMigrate issues no store DDL", async () => {
      setup.captured.length = 0;
      await migrate(setup, ALL_FEATURES);
      // The sync did run, and locked no single store.
      const locks = setup.captured.filter((q) => q.text.includes("pg_advisory_xact_lock"));
      expect(locks.map((q) => q.params)).toEqual([["pg-hybrid-rag:stores"]]);
      expect(
        setup.captured
          .map((q) => q.text.trim())
          .filter((t) => /^(CREATE|ALTER|DROP|REINDEX)\b/i.test(t) && /rag_documents_|rs_/.test(t)),
      ).toEqual([]);
    });
  });

  describe("ragMigrate during a long finalize()", () => {
    test("does not wait for a store that needs no change", async () => {
      const db = await createDb("busy");
      const setup = db.as(SETUP);
      await migrate(setup);
      await manager(setup).create({ name: "busy", ...DEF });
      await db.admin.sql.begin(async (tx) => {
        // What finalize() holds while it builds the index
        await tx.unsafe("SELECT pg_advisory_xact_lock(hashtext('pg-hybrid-rag:store:busy'))");
        await tx.unsafe("LOCK TABLE rag_documents_busy IN SHARE MODE");
        const done = migrate(setup).then(() => "migrated");
        expect(await Promise.race([done, Bun.sleep(10_000).then(() => "blocked")])).toBe(
          "migrated",
        );
      });
    }, 60_000);

    test("enabling VectorChord while it builds leaves only the vchordrq index", async () => {
      const db = await createDb("during");
      const setup = db.as(SETUP);
      await migrate(setup);
      await manager(setup).create({ name: "during", ...DEF });

      let onBuilt = () => {};
      let release = () => {};
      const built = new Promise<void>((resolve) => {
        onBuilt = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      // Holds finalize()'s transaction open right after its ivfflat statement
      const held: TransactionProvider = {
        withConnection: (fn) =>
          setup.tx.withConnection((client) =>
            fn({
              async query<R>(text: string, params: unknown[]): Promise<R[]> {
                const rows = await client.query<R>(text, params);
                if (text.includes("USING ivfflat")) {
                  onBuilt();
                  await released;
                }
                return rows;
              },
            }),
          ),
      };
      const stores = new StoreManager({ txProvider: held, registry: createDefaultRegistry() });
      const finalized = stores.finalize("during", { allowEmpty: true });
      let migrated: Promise<string> | undefined;
      try {
        await Promise.race([built, finalized]);
        migrated = migrate(setup, { vectorchord: true }).then(() => "migrated");
        expect(await Promise.race([migrated, Bun.sleep(10_000).then(() => "blocked")])).toBe(
          "migrated",
        );
      } finally {
        release();
        await Promise.allSettled([finalized, migrated]);
      }
      expect((await finalized).status).toBe("ready");
      const vector = await db.admin.sql.unsafe(
        `SELECT indexname FROM pg_indexes
         WHERE tablename = 'rag_documents_during' AND indexname LIKE '%embedding%'`,
      );
      expect(vector.map((i) => i.indexname)).toEqual(["rs_during_embedding_vchordrq"]);
    }, 60_000);
  });

  describe("RLS on the shared tables", () => {
    const CONFIGS_RLS = {
      relrowsecurity: true,
      relforcerowsecurity: true,
      policies: [["rag_pipeline_configs_tenant_isolation", "*"]],
    };
    const STORES_RLS = {
      relrowsecurity: true,
      relforcerowsecurity: false,
      policies: [["rag_stores_read", "r"]],
    };

    test("an app role with every grant reads rag_stores but cannot write it", async () => {
      const db = await createDb("grants");
      const setup = db.as(SETUP);
      await setup.sql.unsafe(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public
         GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP}`,
      );
      await migrate(setup, { rls: true });
      expect(await rlsState(db, "rag_pipeline_configs")).toEqual(CONFIGS_RLS);
      expect(await rlsState(db, "rag_stores")).toEqual(STORES_RLS);

      // The owner's four operations
      const stores = manager(setup, []);
      await stores.adopt(DEF);
      await stores.create({ name: "main", ...DEF });
      const app = db.as(APP, TENANT_A);
      await storeDb(app, "main").insertChunks(TENANT_A, chunks(WORDS));
      expect((await stores.finalize("main")).status).toBe("ready");
      const moved = { ...EMBEDDER, connection: "second" };
      await stores.update("main", { embedder: moved });
      expect((await stores.get("main"))?.providers.embedder).toEqual(moved);

      const [grants] = await app.sql.unsafe(
        `SELECT bool_and(has_table_privilege('rag_stores', p)) AS every
         FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p`,
      );
      expect(grants.every).toBe(true);
      const all = () => db.admin.sql.unsafe("SELECT * FROM rag_stores ORDER BY name");
      const before = [...(await all())];
      expect([...(await app.sql.unsafe("SELECT * FROM rag_stores ORDER BY name"))]).toEqual(before);
      await expect(
        app.sql.unsafe(
          `INSERT INTO rag_stores (name, table_name, dimensions, config, status, schema_version)
           VALUES ('evil', 'pg_authid', 1, '{}', 'ready', 1)`,
        ),
      ).rejects.toThrow("row-level security");
      await app.sql.unsafe("UPDATE rag_stores SET table_name = 'x_' || name");
      await app.sql.unsafe("DELETE FROM rag_stores");
      expect([...(await all())]).toEqual(before);
      await expect(manager(app, []).update("main", { embedder: EMBEDDER })).rejects.toThrow(
        "cannot write rag_stores",
      );

      // The app role's own work: save, activate, load
      const registry = createDefaultRegistry();
      const configs = new PipelineConfigStore({ txProvider: app.tx, registry });
      const version = await configs.save(TENANT_A, "docs", {
        schemaVersion: 1,
        store: "main",
        index: { chunker: { type: "built-in" } },
        search: { defaults: { language: "en", vectorMinScore: 0.4 } },
      });
      await configs.activate(TENANT_A, "docs", version);
      const factory = new PipelineFactory({
        registry,
        connections: { second: { baseUrl: "http://second.invalid" } },
        txProvider: app.tx,
      });
      expect((await factory.load(TENANT_A, "docs")).store.name).toBe("main");
    }, 60_000);

    test("a database with RLS gets it when ragMigrate runs without the option", async () => {
      const db = await createDb("norls");
      const setup = db.as(SETUP);
      await ragMigrate(setup.tx, { sqlDir: migrationsUpTo(24), rls: true });
      await migrate(setup);
      expect(await rlsState(db, "rag_pipeline_configs")).toEqual(CONFIGS_RLS);
      expect(await rlsState(db, "rag_stores")).toEqual(STORES_RLS);
      // Nothing left to do, and 026 can still be applied
      setup.captured.length = 0;
      await migrate(setup);
      expect(setup.captured.filter((q) => /^(ALTER|DROP|CREATE POLICY)/.test(q.text))).toEqual([]);
      await migrate(setup, { rls: true });
      expect(await rlsState(db, "rag_stores")).toEqual(STORES_RLS);
    }, 60_000);

    test("a database without RLS keeps the shared tables open", async () => {
      const db = await createDb("open");
      await migrate(db.as(SETUP));
      for (const table of ["rag_pipeline_configs", "rag_stores"]) {
        expect(await rlsState(db, table)).toEqual({
          relrowsecurity: false,
          relforcerowsecurity: false,
          policies: [],
        });
      }
    }, 60_000);
  });

  describe("migration 027", () => {
    test("the trigger ignores a planted rag_fts_config(varchar) and stems as before", async () => {
      const db = await createDb("plant");
      const setup = db.as(SETUP);
      await ragMigrate(setup.tx, { sqlDir: migrationsUpTo(26) });
      const texts: Array<[string, string]> = [
        ["en", "running shoes for runners"],
        ["fr", "les chaussures de course"],
        ["ar", "سماعات لاسلكية"],
        ["xx", "running shoes for runners"],
      ];
      const insert = async (seed: number) => {
        for (const [language, text] of texts) {
          await new PostgresRagDatabase(setup.tx).insertChunks(
            TENANT_A,
            chunks([text], language, seed),
          );
        }
        const rows = await setup.sql.unsafe(
          "SELECT language, content_tsvector::text AS v FROM rag_documents WHERE source_id = $1 ORDER BY language",
          [uuid(seed * 1000)],
        );
        return rows.map((row) => [row.language, row.v]);
      };
      const before = await insert(1);
      expect(before.find(([language]) => language === "en")?.[1]).toContain("'run'");
      await migrate(setup);
      await db.admin.sql.unsafe(
        `CREATE FUNCTION rag_fts_config(lang varchar) RETURNS regconfig AS $$
         BEGIN RAISE EXCEPTION 'planted function called'; END; $$ LANGUAGE plpgsql`,
      );
      expect(await insert(2)).toEqual(before);
    }, 60_000);
  });

  describe("vector indexes across ragMigrate", () => {
    const indexes = async (db: Db, name: string) => [
      ...(await db.admin.sql.unsafe(
        "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = $1 ORDER BY indexname",
        [`rag_documents_${name}`],
      )),
    ];

    /** A database with one finalized store holding rows. */
    async function readyStore(label: string, features: Record<string, boolean>) {
      const db = await createDb(label);
      const setup = db.as(SETUP);
      await migrate(setup, features);
      const stores = manager(setup);
      await stores.create({ name: "keep", ...DEF });
      await storeDb(setup, "keep").insertChunks(TENANT_A, chunks(WORDS));
      await stores.finalize("keep");
      return { db, setup };
    }

    test("test_migrate_keeps_ready_store_indexes", async () => {
      for (const [label, features, method] of [
        ["keepivf", { vectorchord: false }, "ivfflat"],
        ["keepvc", { vectorchord: true }, "vchordrq"],
      ] as const) {
        const { db, setup } = await readyStore(label, features);
        const before = await indexes(db, "keep");
        expect(before.map((i) => i.indexname)).toContain(`rs_keep_embedding_${method}`);
        await migrate(setup, features);
        expect(await indexes(db, "keep")).toEqual(before);
      }
    }, 60_000);

    test("enabling VectorChord swaps a ready store's ivfflat index for vchordrq", async () => {
      const { db, setup } = await readyStore("swap", {});
      expect(await exists(db, "rs_keep_embedding_ivfflat")).toBe(true);
      await migrate(setup, { vectorchord: true });
      expect(await exists(db, "rs_keep_embedding_vchordrq")).toBe(true);
      expect(await exists(db, "rs_keep_embedding_ivfflat")).toBe(false);
      // And the swapped index survives the next run.
      const after = await indexes(db, "keep");
      await migrate(setup, { vectorchord: true });
      expect(await indexes(db, "keep")).toEqual(after);
    }, 60_000);
  });

  describe("database migrated only to 024", () => {
    test("test_only_024_migrated", async () => {
      const dir = migrationsUpTo(24);
      const db = await createDb("old");
      const setup = db.as(SETUP);
      await ragMigrate(setup.tx, { sqlDir: dir });
      expect(await exists(db, "rag_stores")).toBe(false);

      const rag = new PostgresRagDatabase(setup.tx);
      await rag.replaceSource(TENANT_A, "doc", uuid(1000), chunks([WORDS[0]]));
      const found = await rag.hybridSearch(params());
      expect(found.vectorRows.length).toBe(1);
      expect(found.keywordRows.length).toBe(1);
      expect(found.ftsRows.length).toBe(1);
      expect(setup.captured.filter((q) => q.text.includes("rag_stores"))).toEqual([]);
    }, 60_000);
  });
});

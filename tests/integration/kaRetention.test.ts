/**
 * Knowledge-agents retention against a live Postgres: PostgresRagDatabase.deleteOlderThan.
 *
 * (a) Index use: the REAL batch DELETE the adapter issues (captured by pgHarness) is EXPLAINed and
 *     its candidate scan must use idx_rag_source_created (migration 023), never a seq scan.
 * (b) Behavior: 1012 matching rows with batchSize 500 are removed in 3 batches (500, 500, 12);
 *     newer rows, other source types and other tenants are untouched.
 * (c) RLS: under a non-superuser role, tenant B cannot delete tenant A's rows.
 *
 * Gated by PG_INTEGRATION=1 (see indexUsage.test.ts for how to run).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import {
  PostgresRagDatabase,
  ragMigrate,
  type SqlClient,
  type TransactionProvider,
} from "../../src/index.js";
import {
  createTestDb,
  databaseUrl,
  dropTestDb,
  explain,
  RUN_INTEGRATION,
  SQL_DIR,
  seed,
  seqScannedRelations,
  sortNodeTypes,
  type TestDb,
  usedIndexes,
  uuid,
} from "./pgHarness.js";

const TENANT = uuid(1);
const OTHER = uuid(2);
const CUTOFF = new Date("2026-06-01T00:00:00Z");
const OLD_NEWS = 1012; // deletable: tenant, 'news', created before CUTOFF
const NEW_NEWS = 38; // 'news' but after CUTOFF
const OLD_DOC = 50; // old but not a listed source type
const OTHER_ROWS = 50; // other tenant, old 'news'

/** Seed two tenants, then stamp source_type / created_at per row group (per tenant, by id). */
async function seedAndStamp(testDb: TestDb): Promise<void> {
  await seed(testDb, {
    tenant: TENANT,
    languages: ["en"],
    rowsPerLanguage: OLD_NEWS + NEW_NEWS + OLD_DOC,
    sourcesPerLanguage: 20,
  });
  await seed(testDb, {
    tenant: OTHER,
    languages: ["en"],
    rowsPerLanguage: OTHER_ROWS,
    sourcesPerLanguage: 5,
  });
  await testDb.sql.unsafe(
    `WITH n AS (
       SELECT id, tenant_id,
              row_number() OVER (PARTITION BY tenant_id ORDER BY id) - 1 AS rn
       FROM rag_documents)
     UPDATE rag_documents d
        SET source_type = CASE WHEN d.tenant_id = $1::uuid AND n.rn >= $2::int + $3::int THEN 'doc' ELSE 'news' END,
            created_at  = CASE WHEN d.tenant_id = $1::uuid AND n.rn >= $2::int AND n.rn < $2::int + $3::int
                               THEN timestamptz '2026-12-01 00:00:00+00'
                               ELSE timestamptz '2026-01-01 00:00:00+00' END
       FROM n WHERE d.id = n.id`,
    [TENANT, OLD_NEWS, NEW_NEWS],
  );
  await testDb.sql.unsafe("ANALYZE rag_documents");
  testDb.reset();
}

async function count(testDb: TestDb, tenant: string, where = "true"): Promise<number> {
  const rows = await testDb.sql.unsafe(
    `SELECT count(*)::int AS n FROM rag_documents WHERE tenant_id = $1 AND ${where}`,
    [tenant],
  );
  return (rows[0] as { n: number }).n;
}

describe.skipIf(!RUN_INTEGRATION)("deleteOlderThan", () => {
  const DB = "rag_ka_retention";
  let testDb: TestDb;
  let db: PostgresRagDatabase;

  beforeAll(async () => {
    testDb = await createTestDb(DB);
    await ragMigrate(testDb.provider, { sqlDir: SQL_DIR });
    await seedAndStamp(testDb);
    db = new PostgresRagDatabase(testDb.provider);
  }, 180_000);
  afterAll(async () => {
    await dropTestDb(testDb, DB);
  });

  for (const [label, sourceTypes] of [
    ["one type", ["nonexistent"]],
    ["several types", ["nonexistent", "other-nonexistent"]],
  ] as const) {
    test(`batch DELETE candidate scan (${label}) uses idx_rag_source_created, no Sort`, async () => {
      testDb.reset();
      // Run a tiny real batch so the adapter issues the production statement, then EXPLAIN it.
      await db.deleteOlderThan({
        tenantId: TENANT,
        sourceTypes: [...sourceTypes],
        olderThan: CUTOFF,
        batchSize: 500,
      });
      const q = testDb.captured.find((c) => c.text.includes("DELETE FROM rag_documents"));
      if (!q) throw new Error("no DELETE captured");
      // enable_sort = off: with no ORDER BY the candidate scan needs no Sort at all; a surviving
      // Sort would re-read and sort the whole expired backlog on every batch.
      const plan = await explain(
        testDb.sql,
        q.text,
        q.params,
        ["idx_rag_tenant", "idx_rag_source", "idx_rag_tenant_created"],
        ["enable_sort = off"],
      );
      expect(usedIndexes(plan)).toContain("idx_rag_source_created");
      expect(seqScannedRelations(plan)).not.toContain("rag_documents");
      expect(sortNodeTypes(plan)).toEqual([]);
    });
  }

  test("deletes only old rows of the listed types, in 3 batches (500, 500, 12)", async () => {
    testDb.reset();
    const deleted = await db.deleteOlderThan({
      tenantId: TENANT,
      sourceTypes: ["news"],
      olderThan: CUTOFF,
      batchSize: 500,
    });
    expect(deleted).toBe(OLD_NEWS);
    expect(
      testDb.captured.filter((c) => c.text.includes("DELETE FROM rag_documents")),
    ).toHaveLength(3);
    expect(await count(testDb, TENANT, "source_type = 'news'")).toBe(NEW_NEWS);
    expect(await count(testDb, TENANT, "source_type = 'doc'")).toBe(OLD_DOC);
    expect(await count(testDb, OTHER)).toBe(OTHER_ROWS);
  });

  test("a second run deletes nothing", async () => {
    expect(
      await db.deleteOlderThan({
        tenantId: TENANT,
        sourceTypes: ["news"],
        olderThan: CUTOFF,
        batchSize: 500,
      }),
    ).toBe(0);
  });
});

// ── RLS: tenant B cannot delete tenant A's rows ──────────────────────────────
describe.skipIf(!RUN_INTEGRATION)("deleteOlderThan under RLS", () => {
  const SUFFIX = Math.random().toString(36).slice(2, 8);
  const DB = `rag_ka_ret_rls_${SUFFIX}`;
  const ROLE = `rag_ka_ret_app_${SUFFIX}`;
  let testDb: TestDb;

  function tenantProvider(tenant: string): TransactionProvider {
    return {
      withConnection: <T>(fn: (client: SqlClient) => Promise<T>): Promise<T> =>
        testDb.sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${ROLE}`);
          await tx.unsafe("SELECT set_config('app.current_tenant_id', $1, true)", [tenant]);
          const client: SqlClient = {
            async query<R = Record<string, unknown>>(
              text: string,
              params: unknown[],
            ): Promise<R[]> {
              return (await tx.unsafe(text, params as postgres.MaybeRow[])) as unknown as R[];
            },
          };
          return fn(client);
        }) as Promise<T>,
    };
  }

  beforeAll(async () => {
    testDb = await createTestDb(DB);
    await ragMigrate(testDb.provider, { sqlDir: SQL_DIR, rls: true });
    await testDb.sql.unsafe(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await testDb.sql.unsafe(`GRANT SELECT, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
    await seedAndStamp(testDb);
  }, 180_000);
  afterAll(async () => {
    await dropTestDb(testDb, DB);
    const admin = postgres(databaseUrl(), { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`);
    } finally {
      await admin.end();
    }
  });

  const params = (tenantId: string) => ({
    tenantId,
    sourceTypes: ["news"],
    olderThan: CUTOFF,
    batchSize: 500,
  });

  test("tenant B deletes nothing of tenant A, even when it names A's tenant id", async () => {
    const dbB = new PostgresRagDatabase(tenantProvider(OTHER), { manageTransaction: false });
    expect(await dbB.deleteOlderThan(params(TENANT))).toBe(0);
    expect(await count(testDb, TENANT, "source_type = 'news'")).toBe(OLD_NEWS + NEW_NEWS);
  });

  test("owning tenant deletes only its own old rows", async () => {
    const dbA = new PostgresRagDatabase(tenantProvider(TENANT), { manageTransaction: false });
    expect(await dbA.deleteOlderThan(params(TENANT))).toBe(OLD_NEWS);
    expect(await count(testDb, TENANT, "source_type = 'news'")).toBe(NEW_NEWS);
    expect(await count(testDb, OTHER)).toBe(OTHER_ROWS);
  });
});

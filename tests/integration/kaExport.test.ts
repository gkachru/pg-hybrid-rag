/**
 * Knowledge-agents vector export against a live Postgres: PostgresRagDatabase.exportVectors.
 *
 * (a) Index use: the REAL export statement (captured by pgHarness) is EXPLAINed for one type, several
 *     types and all types. It must use idx_rag_source_created (migration 023; idx_rag_tenant_created,
 *     migration 024, for all types), never seq-scan rag_documents, and contain no Sort node.
 * (b) Paging: walking the keyset in 3 pages returns every row exactly once, in (created_at, id)
 *     order, even when several rows share one microsecond created_at.
 * (c) RLS: under a non-superuser role, tenant B exports nothing of tenant A.
 *
 * Gated by PG_INTEGRATION=1 (see indexUsage.test.ts for how to run).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import {
  type ExportRow,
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
  pickCaptured,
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
const TOTAL = 60;
const PAGE = 20;
const BEFORE = new Date("2030-01-01T00:00:00Z");

/**
 * Re-stamp the seeded rows: every group of 4 consecutive ids shares ONE microsecond-precision
 * created_at (Date would truncate it to ms, so paging must use created_at_text), and every third
 * row becomes source_type 'faq' so a single-type export is selective.
 */
async function restamp(testDb: TestDb): Promise<void> {
  await testDb.sql.unsafe(`
    WITH n AS (SELECT id, row_number() OVER (ORDER BY id) - 1 AS rn FROM rag_documents
                WHERE tenant_id = '${TENANT}')
    UPDATE rag_documents d
       SET created_at = timestamptz '2026-11-01 00:00:00.123456+00'
                        + (n.rn / 4) * interval '1 second',
           source_type = CASE WHEN n.rn % 3 = 0 THEN 'faq' ELSE 'doc' END
      FROM n WHERE d.id = n.id`);
  await testDb.sql.unsafe("ANALYZE rag_documents");
}

/** Walk the keyset to exhaustion using exportVectors' own created_at_text for the next key. */
async function walk(
  db: PostgresRagDatabase,
  tenantId: string,
  sourceTypes?: string[],
): Promise<ExportRow[][]> {
  const pages: ExportRow[][] = [];
  let after: { createdAt: string; id: string } | undefined;
  for (let i = 0; i < 50; i++) {
    const rows = await db.exportVectors({
      tenantId,
      sourceTypes,
      createdBefore: BEFORE,
      after,
      limit: PAGE,
    });
    if (rows.length === 0) break;
    pages.push(rows);
    const last = rows[rows.length - 1];
    after = { createdAt: last.createdAtText, id: last.id };
    if (rows.length < PAGE) break;
  }
  return pages;
}

describe.skipIf(!RUN_INTEGRATION)("exportVectors (live Postgres)", () => {
  const DB = "rag_ka_export";
  let testDb: TestDb;
  let db: PostgresRagDatabase;

  beforeAll(async () => {
    testDb = await createTestDb(DB);
    await ragMigrate(testDb.provider, { sqlDir: SQL_DIR });
    await seed(testDb, {
      tenant: TENANT,
      languages: ["en"],
      rowsPerLanguage: TOTAL,
      sourcesPerLanguage: 6,
    });
    await seed(testDb, {
      tenant: OTHER,
      languages: ["en"],
      rowsPerLanguage: 5,
      sourcesPerLanguage: 1,
    });
    await restamp(testDb);
    db = new PostgresRagDatabase(testDb.provider);
  }, 120_000);
  afterAll(async () => {
    await dropTestDb(testDb, DB);
  });

  /**
   * EXPLAIN the REAL export statement for one page. `hide` drops the btrees that must NOT be used,
   * so the planner has to reach the intended index; the plan must then be an ordered LIMIT scan
   * (no seq scan, and no Sort / Incremental Sort node anywhere: a sort means the whole remaining
   * window is read and sorted for every page).
   */
  async function expectOrderedScan(
    label: string,
    sourceTypes: string[] | undefined,
    mustUse: string,
    hide: string[],
    after?: { createdAt: string; id: string },
  ): Promise<void> {
    testDb.reset();
    const rows = await db.exportVectors({
      tenantId: TENANT,
      sourceTypes,
      createdBefore: BEFORE,
      after,
      limit: PAGE,
    });
    expect(rows.length, label).toBe(PAGE);
    const q = pickCaptured(testDb.captured, (t) => t.includes("ORDER BY created_at, id"));
    // enable_sort = off: on a 60-row table a Sort is cheap enough to be chosen anyway, so penalize
    // it; a Sort that survives then means the statement shape cannot be served in index order.
    const plan = await explain(testDb.sql, q.text, q.params, hide, ["enable_sort = off"]);
    expect(usedIndexes(plan), label).toContain(mustUse);
    expect(seqScannedRelations(plan), label).not.toContain("rag_documents");
    expect(sortNodeTypes(plan), `${label}: plan must not contain a Sort`).toEqual([]);
  }

  async function firstKey(): Promise<{ createdAt: string; id: string }> {
    const rows = await db.exportVectors({
      tenantId: TENANT,
      createdBefore: BEFORE,
      limit: 5,
    });
    const last = rows[rows.length - 1];
    return { createdAt: last.createdAtText, id: last.id };
  }

  test("single-type export uses idx_rag_source_created in order: no seq scan, no Sort", async () => {
    const hide = ["idx_rag_tenant", "idx_rag_source", "idx_rag_tenant_created"];
    await expectOrderedScan("first page", ["doc"], "idx_rag_source_created", hide);
    await expectOrderedScan(
      "after cursor",
      ["doc"],
      "idx_rag_source_created",
      hide,
      await firstKey(),
    );
  });

  test("multi-type export is one ordered scan per type merged: no seq scan, no Sort", async () => {
    const hide = ["idx_rag_tenant", "idx_rag_source", "idx_rag_tenant_created"];
    await expectOrderedScan("first page", ["doc", "faq"], "idx_rag_source_created", hide);
    await expectOrderedScan(
      "after cursor",
      ["doc", "faq"],
      "idx_rag_source_created",
      hide,
      await firstKey(),
    );
  });

  test("all-types export uses idx_rag_tenant_created (migration 024): no seq scan, no Sort", async () => {
    const hide = ["idx_rag_tenant", "idx_rag_source", "idx_rag_source_created"];
    await expectOrderedScan("first page", undefined, "idx_rag_tenant_created", hide);
    await expectOrderedScan(
      "after cursor",
      undefined,
      "idx_rag_tenant_created",
      hide,
      await firstKey(),
    );
  });

  test("multi-type export returns each row once, in order, across pages", async () => {
    const pages = await walk(db, TENANT, ["doc", "faq", "doc"]);
    const all = pages.flat();
    expect(all.length).toBe(TOTAL);
    expect(new Set(all.map((r) => r.id)).size).toBe(TOTAL);
    const truth = await testDb.sql`
      SELECT id FROM rag_documents WHERE tenant_id = ${TENANT} ORDER BY created_at, id`;
    expect(all.map((r) => r.id)).toEqual(truth.map((r) => r.id as string));
  });

  test("3 pages, no gaps or duplicates, rows share one microsecond created_at", async () => {
    const pages = await walk(db, TENANT);
    expect(pages.map((p) => p.length)).toEqual([PAGE, PAGE, PAGE]);
    const all = pages.flat();
    expect(all.length).toBe(TOTAL);
    expect(new Set(all.map((r) => r.id)).size).toBe(TOTAL);

    // Ground truth straight from the table, in the same order.
    const truth = await testDb.sql`
      SELECT id FROM rag_documents WHERE tenant_id = ${TENANT} ORDER BY created_at, id`;
    expect(all.map((r) => r.id)).toEqual(truth.map((r) => r.id as string));

    // The test is only meaningful if rows really tie on created_at at microsecond precision.
    const texts = all.map((r) => r.createdAtText);
    expect(texts.length - new Set(texts).size).toBeGreaterThan(0);
    expect(texts[0]).toContain(".123456");
    for (const r of all) {
      expect(r.embedding.length).toBe(384);
      expect(r.sourceType === "doc" || r.sourceType === "faq").toBe(true);
    }
  });

  test("source type filter and window bounds are honored", async () => {
    const faq = (await walk(db, TENANT, ["faq"])).flat();
    expect(faq.length).toBe(TOTAL / 3);
    expect(faq.every((r) => r.sourceType === "faq")).toBe(true);

    const rows = await db.exportVectors({
      tenantId: TENANT,
      createdAfter: new Date("2026-11-01T00:00:05Z"),
      createdBefore: new Date("2026-11-01T00:00:10Z"),
      limit: 1000,
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.createdAt.getTime()).toBeGreaterThanOrEqual(Date.parse("2026-11-01T00:00:05Z"));
      expect(r.createdAt.getTime()).toBeLessThan(Date.parse("2026-11-01T00:00:10Z"));
    }
  });

  test("another tenant's rows are never exported", async () => {
    const other = (await walk(db, OTHER)).flat();
    expect(other.length).toBe(5);
    const mine = new Set((await walk(db, TENANT)).flat().map((r) => r.id));
    expect(other.some((r) => mine.has(r.id))).toBe(false);
    expect(
      await db.exportVectors({ tenantId: uuid(99), createdBefore: BEFORE, limit: 10 }),
    ).toEqual([]);
  });
});

// ── RLS: tenant B exports nothing of tenant A ────────────────────────────────
describe.skipIf(!RUN_INTEGRATION)("exportVectors under RLS", () => {
  const SUFFIX = Math.random().toString(36).slice(2, 8);
  const DB = `rag_ka_export_rls_${SUFFIX}`;
  const ROLE = `rag_ka_export_app_${SUFFIX}`;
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
    await testDb.sql.unsafe(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
    // Seed as the (superuser) owner, which bypasses RLS.
    await seed(testDb, {
      tenant: TENANT,
      languages: ["en"],
      rowsPerLanguage: 12,
      sourcesPerLanguage: 3,
    });
  }, 120_000);
  afterAll(async () => {
    await dropTestDb(testDb, DB);
    const admin = postgres(databaseUrl(), { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(`DROP ROLE IF EXISTS ${ROLE}`);
    } finally {
      await admin.end();
    }
  });

  const params = (tenantId: string) => ({ tenantId, createdBefore: BEFORE, limit: 100 });

  test("owning tenant exports its rows", async () => {
    const db = new PostgresRagDatabase(tenantProvider(TENANT), { manageTransaction: false });
    expect((await db.exportVectors(params(TENANT))).length).toBe(12);
  });

  test("tenant B exports nothing of tenant A, even when it asks for A's tenant id", async () => {
    const db = new PostgresRagDatabase(tenantProvider(OTHER), { manageTransaction: false });
    expect(await db.exportVectors(params(OTHER))).toEqual([]);
    expect(await db.exportVectors(params(TENANT))).toEqual([]);
  });
});

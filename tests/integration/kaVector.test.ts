/**
 * Knowledge-agents vector search against a live Postgres: PostgresRagDatabase.vectorSearch.
 *
 * (a) Index use: the REAL statement the adapter issues (captured by pgHarness) for a direct
 *     embedding search and for each reference mode (all / mean / first / explicit chunk) is
 *     EXPLAINed and must use the vector index (ivfflat on the default install, vchordrq with the
 *     gated extension) and never seq-scan rag_documents.
 * (b) Behavior: missing reference throws, results honor tenant scoping.
 * (c) RLS: under a non-superuser role, tenant B sees nothing of tenant A.
 *
 * Gated by PG_INTEGRATION=1 (see indexUsage.test.ts for how to run).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import {
  PostgresRagDatabase,
  type ReferenceMode,
  ReferenceNotFoundError,
  ragMigrate,
  type SqlClient,
  type TransactionProvider,
  type VectorSearchParams,
} from "../../src/index.js";
import {
  createTestDb,
  databaseUrl,
  dropTestDb,
  explain,
  pickCaptured,
  RUN_INTEGRATION,
  randomVector,
  SQL_DIR,
  seed,
  seqScannedRelations,
  type TestDb,
  usedIndexes,
  uuid,
} from "./pgHarness.js";

const TENANT = uuid(1);
const OTHER = uuid(2);
const REF_SOURCE = uuid(1000); // seeded: chunk indexes 0, 20, 40, ...
const vec = (seed: number) => `[${randomVector(seed).join(",")}]`;

const isVectorStmt = (t: string) => t.includes("<=>");

/**
 * The reference statement's `ref` CTE legitimately reads rag_documents through idx_rag_source
 * (tenant, source_type, source_id), so that btree must stay visible there; only idx_rag_tenant is
 * hidden. The direct statement hides both, as in indexUsage.test.ts.
 */
const HIDE_DIRECT = ["idx_rag_tenant", "idx_rag_source"];
const HIDE_REFERENCE = ["idx_rag_tenant"];

type Case = { name: string; params: VectorSearchParams; hide: string[] };

function cases(): Case[] {
  const base = { tenantId: TENANT, limit: 10, minScore: 0 };
  const ref = (mode: ReferenceMode, chunkIndex?: string): VectorSearchParams => ({
    ...base,
    reference: { sourceType: "doc", sourceId: REF_SOURCE, mode, chunkIndex },
    excludeSelf: "source",
  });
  return [
    { name: "direct", params: { ...base, embeddingStr: vec(7) }, hide: HIDE_DIRECT },
    { name: "reference all", params: ref("all"), hide: HIDE_REFERENCE },
    { name: "reference mean", params: ref("mean"), hide: HIDE_REFERENCE },
    { name: "reference first", params: ref("first"), hide: HIDE_REFERENCE },
    { name: "reference explicit chunk", params: ref("all", "20"), hide: HIDE_REFERENCE },
  ];
}

function indexSuite(label: string, dbName: string, index: string, gated: boolean) {
  describe.skipIf(!RUN_INTEGRATION)(`vectorSearch index usage — ${label}`, () => {
    let testDb: TestDb;
    let db: PostgresRagDatabase;

    beforeAll(async () => {
      testDb = await createTestDb(dbName);
      await ragMigrate(
        testDb.provider,
        gated ? { sqlDir: SQL_DIR, vectorchord: true } : { sqlDir: SQL_DIR },
      );
      await seed(testDb, {
        tenant: TENANT,
        languages: ["en"],
        rowsPerLanguage: 300,
        sourcesPerLanguage: 20,
      });
      db = new PostgresRagDatabase(testDb.provider);
    }, 120_000);
    afterAll(async () => {
      await dropTestDb(testDb, dbName);
    });

    for (const c of cases()) {
      test(`${c.name} → ${index}`, async () => {
        testDb.reset();
        const rows = await db.vectorSearch(c.params);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every((r) => r.chunkIndex !== undefined)).toBe(true);
        const q = pickCaptured(testDb.captured, isVectorStmt);
        const plan = await explain(testDb.sql, q.text, q.params, c.hide);
        expect(usedIndexes(plan)).toContain(index);
        expect(seqScannedRelations(plan)).not.toContain("rag_documents");
      });
    }

    test("missing reference throws ReferenceNotFoundError", async () => {
      await expect(
        db.vectorSearch({
          tenantId: TENANT,
          limit: 5,
          minScore: 0,
          reference: { sourceType: "doc", sourceId: uuid(424242), mode: "all" },
          excludeSelf: "source",
        }),
      ).rejects.toBeInstanceOf(ReferenceNotFoundError);
    });

    test("another tenant's rows are never returned or referenced", async () => {
      const direct = await db.vectorSearch({
        tenantId: OTHER,
        limit: 5,
        minScore: 0,
        embeddingStr: vec(7),
      });
      expect(direct).toEqual([]);
      await expect(
        db.vectorSearch({
          tenantId: OTHER,
          limit: 5,
          minScore: 0,
          reference: { sourceType: "doc", sourceId: REF_SOURCE, mode: "all" },
          excludeSelf: "source",
        }),
      ).rejects.toBeInstanceOf(ReferenceNotFoundError);
    });
  });
}

indexSuite("default (ivfflat)", "rag_ka_vec_default", "idx_rag_embedding_ivfflat", false);
indexSuite("gated (vchordrq)", "rag_ka_vec_gated", "idx_rag_embedding_vchordrq", true);

// ── RLS: tenant B sees nothing of tenant A ───────────────────────────────────
describe.skipIf(!RUN_INTEGRATION)("vectorSearch under RLS", () => {
  const SUFFIX = Math.random().toString(36).slice(2, 8);
  const DB = `rag_ka_vec_rls_${SUFFIX}`;
  const ROLE = `rag_ka_vec_app_${SUFFIX}`;
  let testDb: TestDb;

  /** Provider that runs everything in one transaction as the RLS-bound role with the tenant set. */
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
      rowsPerLanguage: 60,
      sourcesPerLanguage: 6,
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

  const params = (tenantId: string): VectorSearchParams => ({
    tenantId,
    limit: 5,
    minScore: 0,
    embeddingStr: vec(7),
  });

  test("owning tenant gets rows", async () => {
    const db = new PostgresRagDatabase(tenantProvider(TENANT), { manageTransaction: false });
    expect((await db.vectorSearch(params(TENANT))).length).toBeGreaterThan(0);
  });

  test("tenant B gets nothing of tenant A, even when it asks for A's tenant id", async () => {
    const db = new PostgresRagDatabase(tenantProvider(OTHER), { manageTransaction: false });
    expect(await db.vectorSearch(params(OTHER))).toEqual([]);
    expect(await db.vectorSearch(params(TENANT))).toEqual([]);
  });

  test("tenant B cannot use A's source as a reference", async () => {
    const db = new PostgresRagDatabase(tenantProvider(OTHER), { manageTransaction: false });
    for (const tenantId of [OTHER, TENANT]) {
      await expect(
        db.vectorSearch({
          tenantId,
          limit: 5,
          minScore: 0,
          reference: { sourceType: "doc", sourceId: REF_SOURCE, mode: "mean" },
          excludeSelf: "source",
        }),
      ).rejects.toBeInstanceOf(ReferenceNotFoundError);
    }
  });
});

/**
 * More chunks than one INSERT can bind (10 parameters each, 65535 per statement) against a live
 * Postgres: all batches land, and a failure in the last one leaves the table as it was.
 *
 * Gated by PG_INTEGRATION=1 (see indexUsage.test.ts for how to run).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  PostgresRagDatabase,
  ragMigrate,
  type SqlClient,
  type TransactionProvider,
} from "../../src/index.js";
import {
  createTestDb,
  dropTestDb,
  RUN_INTEGRATION,
  SQL_DIR,
  type TestDb,
  uuid,
} from "./pgHarness.js";

const DB_NAME = "rag_large_insert_test";
const TENANT = uuid(1);
const SOURCE = uuid(2);
/** Small vectors: the parameter count, not the vector size, is under test. */
const DIM = 8;
const CHUNKS = 7000;
const OLD = 3;

const chunks = (n: number, content: string) =>
  Array.from({ length: n }, (_, i) => ({
    sourceType: "faq",
    sourceId: SOURCE,
    chunkIndex: String(i),
    content: `${content} ${i}`,
    contentNormalized: `${content} ${i}`,
    language: "en",
    embedding: Array.from({ length: DIM }, () => Math.random()),
    metadata: "{}",
  }));

/** The last chunk has the wrong vector length, so only the last batch is rejected by Postgres. */
const badLast = () => {
  const rows = chunks(CHUNKS, "new");
  rows[CHUNKS - 1].embedding = [1];
  return rows;
};

describe.skipIf(!RUN_INTEGRATION)("inserts above the parameter limit", () => {
  let testDb: TestDb;

  const rows = async () => {
    const r = await testDb.sql.unsafe(
      `SELECT count(*) FILTER (WHERE content LIKE 'old %')::int AS old,
              count(*) FILTER (WHERE content LIKE 'new %')::int AS new,
              count(DISTINCT chunk_index)::int AS indexes
       FROM rag_documents`,
    );
    return { ...r[0] };
  };

  beforeAll(async () => {
    testDb = await createTestDb(DB_NAME);
    await ragMigrate(testDb.provider, { sqlDir: SQL_DIR, embeddingDimensions: DIM });
  });

  afterAll(async () => {
    if (testDb) await dropTestDb(testDb, DB_NAME);
  });

  beforeEach(async () => {
    await testDb.sql.unsafe("TRUNCATE rag_documents");
    await new PostgresRagDatabase(testDb.provider).insertChunks(TENANT, chunks(OLD, "old"));
  });

  test("replaceSource stores every chunk", async () => {
    const db = new PostgresRagDatabase(testDb.provider);
    await db.replaceSource(TENANT, "faq", SOURCE, chunks(CHUNKS, "new"));
    expect(await rows()).toEqual({ old: 0, new: CHUNKS, indexes: CHUNKS });
  });

  test("insertChunks stores every chunk", async () => {
    await new PostgresRagDatabase(testDb.provider).insertChunks(TENANT, chunks(CHUNKS, "new"));
    expect(await rows()).toEqual({ old: OLD, new: CHUNKS, indexes: CHUNKS });
  });

  test("a failure in the last batch keeps the old rows (replaceSource)", async () => {
    const db = new PostgresRagDatabase(testDb.provider);
    await expect(db.replaceSource(TENANT, "faq", SOURCE, badLast())).rejects.toThrow(/dimensions/);
    expect(await rows()).toEqual({ old: OLD, new: 0, indexes: OLD });
  });

  test("a failure in the last batch inserts nothing (insertChunks)", async () => {
    const db = new PostgresRagDatabase(testDb.provider);
    await expect(db.insertChunks(TENANT, badLast())).rejects.toThrow(/dimensions/);
    expect(await rows()).toEqual({ old: OLD, new: 0, indexes: OLD });
  });

  test("the consumer's transaction rolls every batch back (manageTransaction: false)", async () => {
    const run = testDb.sql.begin(async (tx) => {
      const provider: TransactionProvider = {
        withConnection: <T>(fn: (c: SqlClient) => Promise<T>) =>
          fn({
            query: async <R>(text: string, params: unknown[]) =>
              (await tx.unsafe(text, params as never[])) as unknown as R[],
          }),
      };
      const db = new PostgresRagDatabase(provider, { manageTransaction: false });
      await db.replaceSource(TENANT, "faq", SOURCE, badLast());
    });
    await expect(run).rejects.toThrow(/dimensions/);
    expect(await rows()).toEqual({ old: OLD, new: 0, indexes: OLD });
  });
});

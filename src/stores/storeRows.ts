import { withTransaction } from "../adapters/pgContext.js";
import type { StoreFeatures, StoreProviders, StoreRecord } from "../config/types.js";
import type { SqlClient } from "../interfaces.js";

/** Runs parameterless statements in order. */
export async function runStatements(client: SqlClient, statements: string[]): Promise<void> {
  for (const statement of statements) await client.query(statement, []);
}

/** Waits for the advisory lock `lockKey` and holds it until the transaction ends. */
export async function takeLock(client: SqlClient, lockKey: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey]);
}

/**
 * Runs `fn` in a transaction that first takes the advisory lock `lockKey`.
 * READ COMMITTED, whatever the database's default: under repeatable read the snapshot is older
 * than the lock, so `fn` would not see what the previous holder committed.
 */
export function lockedTransaction<T>(
  client: SqlClient,
  manageTransaction: boolean,
  lockKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withTransaction(client, manageTransaction, async () => {
    if (manageTransaction) await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED", []);
    await takeLock(client, lockKey);
    return fn();
  });
}

/** Reads one `rag_stores` row, or null when the store does not exist. */
export async function readStore(client: SqlClient, name: string): Promise<StoreRecord | null> {
  const [row] = await client.query(
    "SELECT name, table_name, dimensions, config, status, schema_version FROM rag_stores WHERE name = $1",
    [name],
  );
  if (!row) return null;
  return {
    name: row.name as string,
    tableName: row.table_name as string,
    dimensions: Number(row.dimensions),
    // JSONB comes back parsed or as a string, depending on the driver
    providers: (typeof row.config === "string"
      ? JSON.parse(row.config)
      : row.config) as StoreProviders,
    status: row.status as StoreRecord["status"],
    schemaVersion: Number(row.schema_version),
  };
}

/**
 * The optional features `rag_documents` has, read from the Postgres catalog so that
 * it also works when the SQL was applied by another tool.
 */
export async function readFeatures(client: SqlClient): Promise<StoreFeatures> {
  const [row] = await client.query(
    `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
      to_regclass('idx_rag_content_bigm') IS NOT NULL AS cjk,
      to_regclass('idx_rag_bm25_en') IS NOT NULL AS bm25,
      to_regclass('idx_rag_embedding_vchordrq') IS NOT NULL AS vectorchord
    FROM pg_class c WHERE c.oid = to_regclass('rag_documents')`,
    [],
  );
  if (!row) throw new Error("Table rag_documents does not exist; run ragMigrate first");
  return {
    rls: row.rls === true,
    forceRls: row.force_rls === true,
    cjk: row.cjk === true,
    bm25: row.bm25 === true,
    vectorchord: row.vectorchord === true,
  };
}

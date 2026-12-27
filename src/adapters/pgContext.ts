import type { SqlClient, TransactionProvider } from "../interfaces.js";

/** Shared adapter state handed to the pg* modules by PostgresRagDatabase. */
export interface PgContext {
  txProvider: TransactionProvider;
  /** Documents table (already validated). Absent means the default. */
  table?: string;
  manageTransaction: boolean;
  /** PostgresRagDatabase.runTuned, bound. */
  runTuned(
    client: SqlClient,
    gucs: Array<{ name: string; value: string }>,
    sql: string,
    params: unknown[],
  ): Promise<Record<string, unknown>[]>;
  /** The vector-leg GUC list (probes, + iterative_scan/max_probes when iterative). */
  vectorGucs(): Array<{ name: string; value: string }>;
  iterative: boolean;
  /** Throws when embeddingDimensions is set and the "[a,b,..]" literal has another length. */
  checkEmbedding(embeddingStr: string): void;
}

/**
 * Run `fn` on `client` inside BEGIN/COMMIT (ROLLBACK on error, rethrowing the original error).
 * With `manageTransaction` false the consumer owns the transaction, so `fn` runs as-is.
 */
export async function withTransaction<T>(
  client: SqlClient,
  manageTransaction: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  if (!manageTransaction) return fn();
  await client.query("BEGIN", []);
  try {
    const result = await fn();
    await client.query("COMMIT", []);
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK", []);
    } catch {
      // ignore rollback failure; surface the original error
    }
    throw err;
  }
}

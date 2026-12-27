import { RetentionIncompleteError } from "../errors.js";
import type { SqlClient } from "../interfaces.js";
import type { DeleteOlderThanParams } from "../types.js";
import { type PgContext, withTransaction } from "./pgContext.js";
import { buildDeleteBatchSql } from "./retentionSql.js";

type DeleteBuilder = (
  p: DeleteOlderThanParams,
  table?: string,
) => { sql: string; params: unknown[] };

/** Run one batch statement; returns the number of rows it deleted (`RETURNING id` row count). */
async function runBatch(ctx: PgContext, sql: string, params: unknown[]): Promise<number> {
  return ctx.txProvider.withConnection(async (client: SqlClient) =>
    withTransaction(
      client,
      ctx.manageTransaction,
      async () => (await client.query(sql, params)).length,
    ),
  );
}

/**
 * Delete rows older than `p.olderThan` in batches of `p.batchSize`, each batch in its own
 * connection + transaction so locks and WAL stay bounded. Stops at the first short batch.
 * Returns the total number of rows deleted. When a batch fails after earlier batches committed,
 * throws RetentionIncompleteError carrying the rows already deleted.
 */
export async function deleteOlderThan(
  ctx: PgContext,
  p: DeleteOlderThanParams,
  buildSql: DeleteBuilder = buildDeleteBatchSql,
): Promise<number> {
  // This method is public on PostgresRagDatabase: without this check batchSize 0 loops forever.
  if (!(Number.isInteger(p.batchSize) && p.batchSize >= 1)) {
    throw new Error(`batchSize must be a positive integer (got ${p.batchSize})`);
  }
  const { sql, params } = buildSql(p, ctx.table);
  let total = 0;
  for (;;) {
    let n: number;
    try {
      n = await runBatch(ctx, sql, params);
    } catch (err) {
      if (total > 0) throw new RetentionIncompleteError(total, err);
      throw err;
    }
    total += n;
    if (n < p.batchSize) return total;
  }
}

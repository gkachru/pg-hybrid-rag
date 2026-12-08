import type { SqlClient } from "../interfaces.js";
import type { DeleteOlderThanParams } from "../types.js";
import type { PgContext } from "./pgContext.js";
import { buildDeleteBatchSql } from "./retentionSql.js";

type DeleteBuilder = (p: DeleteOlderThanParams) => { sql: string; params: unknown[] };

/** Run one batch statement; returns the number of rows it deleted (`RETURNING id` row count). */
async function runBatch(ctx: PgContext, sql: string, params: unknown[]): Promise<number> {
  return ctx.txProvider.withConnection(async (client: SqlClient) => {
    // Ambient-transaction mode: the consumer owns BEGIN/COMMIT.
    if (!ctx.manageTransaction) {
      return (await client.query(sql, params)).length;
    }
    await client.query("BEGIN", []);
    try {
      const rows = await client.query(sql, params);
      await client.query("COMMIT", []);
      return rows.length;
    } catch (err) {
      try {
        await client.query("ROLLBACK", []);
      } catch {
        // ignore rollback failure; surface the original error
      }
      throw err;
    }
  });
}

/**
 * Delete rows older than `p.olderThan` in batches of `p.batchSize`, each batch in its own
 * connection + transaction so locks and WAL stay bounded. Stops at the first short batch.
 * Returns the total number of rows deleted.
 */
export async function deleteOlderThan(
  ctx: PgContext,
  p: DeleteOlderThanParams,
  buildSql: DeleteBuilder = buildDeleteBatchSql,
): Promise<number> {
  const { sql, params } = buildSql(p);
  let total = 0;
  for (;;) {
    const n = await runBatch(ctx, sql, params);
    total += n;
    if (n < p.batchSize) return total;
  }
}

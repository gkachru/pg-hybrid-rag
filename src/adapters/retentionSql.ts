import type { DeleteOlderThanParams } from "../types.js";
import { assertIdentifier, DEFAULT_TABLE } from "./tableName.js";

/**
 * One retention batch: delete up to `batchSize` rows older than `olderThan` for the given source
 * types, tenant-scoped. `RETURNING id` lets the caller count deleted rows.
 *
 * No ORDER BY: every row older than the cutoff is deleted by the batch loop anyway, so the order
 * is irrelevant, and `ORDER BY created_at, id` over `= ANY(...)` cannot use idx_rag_source_created
 * in order — it would re-sort the whole expired backlog on every batch. Without it the planner
 * stops the index scan after `batchSize` rows.
 * $1 tenant, $2 comma-joined source types, $3 cutoff (ISO), $4 batch size.
 */
export function buildDeleteBatchSql(
  p: DeleteOlderThanParams,
  table = DEFAULT_TABLE,
): { sql: string; params: unknown[] } {
  const source = assertIdentifier(table);
  for (const t of p.sourceTypes) {
    if (t.includes(",")) {
      throw new Error(
        `sourceTypes values must not contain a comma (got ${JSON.stringify(t)}); ` +
          "the string_to_array() binding splits on commas.",
      );
    }
  }
  const sql = `
    DELETE FROM ${source}
    WHERE id IN (
      SELECT id FROM ${source}
      WHERE tenant_id = $1
        AND source_type = ANY(string_to_array($2::text, ','))
        AND created_at < $3::timestamptz
      LIMIT $4
    )
    AND tenant_id = $1
    RETURNING id
  `;
  return {
    sql,
    params: [p.tenantId, p.sourceTypes.join(","), p.olderThan.toISOString(), p.batchSize],
  };
}

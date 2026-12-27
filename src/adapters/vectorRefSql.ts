import type { VectorSearchParams } from "../types.js";
import { buildFilters } from "./sqlHelpers.js";
import { assertIdentifier, DEFAULT_TABLE } from "./tableName.js";

/**
 * Most reference chunks that reference mode "all" runs a nearest-neighbour scan for. Each reference
 * chunk costs one ANN scan (~7-10 ms on a 180k-row ivfflat table), so an unbounded "all" over a
 * 100-chunk source took about a second. The first chunks of the source are used, in chunk order
 * (`chunk_index` compared numerically for digit strings), so a source with at most this many chunks
 * is searched exactly and a longer one is searched by its leading chunks. `ref_count`, the
 * "reference not found" check and `excludeSelf: "chunk"` still see every reference chunk.
 */
export const MAX_REFERENCE_CHUNKS = 20;

/**
 * Build the reference-based vector search statement (`similarTo` / near-duplicates).
 *
 * Shape: a tenant-scoped `ref` CTE selects the reference chunk(s); the outer query is
 * `SELECT r.ref_count, d.* FROM (SELECT count(*) AS ref_count FROM ref) r LEFT JOIN LATERAL (...) h ON true
 * LEFT JOIN rag_documents d ON d.id = h.id` so the caller can tell "reference not found" (ref_count 0)
 * from "no hits" (one row, null id). The lateral scans and groups narrow `(id, score)` rows only; the
 * wide columns (content, metadata, attributes) are joined back by primary key for the final page.
 *
 *  - "all":  nearest neighbours per reference chunk (at most MAX_REFERENCE_CHUNKS of them), keeping
 *            the max score per hit row.
 *  - "mean": one query vector, `avg(embedding)` of the reference chunks.
 *  - "first": the reference chunk with chunk_index '0'.
 *  - An explicit `reference.chunkIndex` binds that chunk, whatever the mode.
 *
 * Params: [tenantId, sourceType, sourceId, chunkIndex?, minScore, limit, ...filters]. Every statement
 * filters `tenant_id = $1`, including the `ref` CTE and the join-back, so a reference can never read
 * another tenant's rows.
 *
 * With `iterative` the score floor sits outside the ordered/limited subquery (a WHERE inside would stop
 * an iterative index scan early) and the final order re-sorts, since relaxed_order may emit rows slightly
 * out of order.
 */
export function buildReferenceVectorSql(
  p: VectorSearchParams,
  iterative: boolean,
  table = DEFAULT_TABLE,
): { sql: string; params: unknown[] } {
  const source = assertIdentifier(table);
  const ref = p.reference;
  if (!ref) throw new Error("buildReferenceVectorSql requires params.reference");

  const params: unknown[] = [p.tenantId, ref.sourceType, ref.sourceId];
  const chunk = ref.chunkIndex ?? (ref.mode === "first" ? "0" : undefined);
  let chunkClause = "";
  if (chunk !== undefined) {
    params.push(chunk);
    chunkClause = `AND chunk_index = $${params.length}`;
  }
  params.push(p.minScore);
  const minIdx = params.length;
  params.push(p.limit);
  const limIdx = params.length;

  const f = buildFilters(p, params.length + 1);
  params.push(...f.params);

  let exclude = "";
  if (p.excludeSelf === "source") {
    // IS NOT DISTINCT FROM: a NULL source_id must not turn the NOT(...) into NULL and drop the row.
    exclude = "AND NOT (source_type = $2 AND source_id IS NOT DISTINCT FROM $3::uuid)";
  } else if (p.excludeSelf === "chunk") {
    exclude = "AND id NOT IN (SELECT ref_id FROM ref)";
  }

  const mean = ref.mode === "mean" && chunk === undefined;
  // "all" over a whole source scans from a capped CTE; a single bound chunk is one row already.
  const capped = !mean && chunk === undefined;
  const vecSource = mean ? "qv" : capped ? "scan_ref" : "ref";
  const extraCtes = mean
    ? ",\n  qv AS (SELECT avg(ref_emb) AS ref_emb FROM ref)"
    : capped
      ? `,\n  scan_ref AS (SELECT ref_emb FROM ref ORDER BY length(chunk_index), chunk_index, ref_id LIMIT ${MAX_REFERENCE_CHUNKS})`
      : "";

  const neighbours = iterative
    ? `SELECT id, embedding <=> ${vecSource}.ref_emb AS distance
          FROM ${source}
          WHERE tenant_id = $1
            ${exclude}
            ${f.clause}
          ORDER BY embedding <=> ${vecSource}.ref_emb
          LIMIT $${limIdx}`
    : `SELECT id, 1 - (embedding <=> ${vecSource}.ref_emb) AS score
          FROM ${source}
          WHERE tenant_id = $1
            AND 1 - (embedding <=> ${vecSource}.ref_emb) >= $${minIdx}
            ${exclude}
            ${f.clause}
          ORDER BY embedding <=> ${vecSource}.ref_emb
          LIMIT $${limIdx}`;
  const scoreExpr = iterative ? "1 - n.distance" : "n.score";
  const where = iterative ? `WHERE 1 - n.distance >= $${minIdx}` : "";

  const sql = `
WITH ref AS MATERIALIZED (
  SELECT id AS ref_id, embedding AS ref_emb, chunk_index
  FROM ${source}
  WHERE tenant_id = $1
    AND source_type = $2
    AND source_id = $3::uuid
    ${chunkClause}
)${extraCtes}
SELECT r.ref_count, d.id, d.content, d.source_type, d.source_id, d.chunk_index, d.metadata,
       d.attributes::text AS attributes, h.score
FROM (SELECT count(*) AS ref_count FROM ref) r
LEFT JOIN LATERAL (
  SELECT n.id, max(${scoreExpr}) AS score
  FROM ${vecSource}
  CROSS JOIN LATERAL (
          ${neighbours}
  ) n
  ${where}
  GROUP BY n.id
  ORDER BY max(${scoreExpr}) DESC, n.id
  LIMIT $${limIdx}
) h ON true
LEFT JOIN ${source} d ON d.id = h.id AND d.tenant_id = $1
ORDER BY h.score DESC NULLS LAST, h.id
`;
  return { sql, params };
}

import type { VectorSearchParams } from "../types.js";
import { buildFilters } from "./sqlHelpers.js";

const HIT_COLUMNS = "id, content, source_type, source_id, chunk_index, metadata";

/**
 * Build the reference-based vector search statement (`similarTo` / near-duplicates).
 *
 * Shape: a tenant-scoped `ref` CTE selects the reference chunk(s); the outer query is
 * `SELECT r.ref_count, h.* FROM (SELECT count(*) AS ref_count FROM ref) r LEFT JOIN LATERAL (...) h ON true`
 * so the caller can tell "reference not found" (ref_count 0) from "no hits" (one row, null id).
 *
 *  - "all":  nearest neighbours per reference chunk, keeping the max score per hit row.
 *  - "mean": one query vector, `avg(embedding)` of the reference chunks.
 *  - "first": the reference chunk with chunk_index '0'.
 *  - An explicit `reference.chunkIndex` binds that chunk, whatever the mode.
 *
 * Params: [tenantId, sourceType, sourceId, chunkIndex?, minScore, limit, ...filters]. Every statement
 * filters `tenant_id = $1`, including the `ref` CTE, so a reference can never read another tenant's rows.
 *
 * With `iterative` the score floor sits outside the ordered/limited subquery (a WHERE inside would stop
 * an iterative index scan early) and the final order re-sorts, since relaxed_order may emit rows slightly
 * out of order.
 */
export function buildReferenceVectorSql(
  p: VectorSearchParams,
  iterative: boolean,
): { sql: string; params: unknown[] } {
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
    exclude = "AND NOT (source_type = $2 AND source_id = $3::uuid)";
  } else if (p.excludeSelf === "chunk") {
    exclude = "AND id NOT IN (SELECT ref_id FROM ref)";
  }

  const mean = ref.mode === "mean" && chunk === undefined;
  const vecSource = mean ? "qv" : "ref";
  const qv = mean ? ",\n  qv AS (SELECT avg(ref_emb) AS ref_emb FROM ref)" : "";

  const neighbours = iterative
    ? `SELECT ${HIT_COLUMNS}, attributes::text AS attributes,
                 embedding <=> ${vecSource}.ref_emb AS distance
          FROM rag_documents
          WHERE tenant_id = $1
            ${exclude}
            ${f.clause}
          ORDER BY embedding <=> ${vecSource}.ref_emb
          LIMIT $${limIdx}`
    : `SELECT ${HIT_COLUMNS}, attributes::text AS attributes,
                 1 - (embedding <=> ${vecSource}.ref_emb) AS score
          FROM rag_documents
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
  SELECT id AS ref_id, embedding AS ref_emb
  FROM rag_documents
  WHERE tenant_id = $1
    AND source_type = $2
    AND source_id = $3::uuid
    ${chunkClause}
)${qv}
SELECT r.ref_count, h.id, h.content, h.source_type, h.source_id, h.chunk_index, h.metadata,
       h.attributes, h.score
FROM (SELECT count(*) AS ref_count FROM ref) r
LEFT JOIN LATERAL (
  SELECT n.id, n.content, n.source_type, n.source_id, n.chunk_index, n.metadata, n.attributes,
         max(${scoreExpr}) AS score
  FROM ${vecSource}
  CROSS JOIN LATERAL (
          ${neighbours}
  ) n
  ${where}
  GROUP BY n.id, n.content, n.source_type, n.source_id, n.chunk_index, n.metadata, n.attributes
  ORDER BY max(${scoreExpr}) DESC, n.id
  LIMIT $${limIdx}
) h ON true
`;
  return { sql, params };
}

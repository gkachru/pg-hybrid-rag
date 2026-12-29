import type { VectorSearchParams } from "../types.js";
import { buildFilters } from "./sqlHelpers.js";
import { assertIdentifier, DEFAULT_TABLE } from "./tableName.js";

const HIT_COLUMNS = "id, content, source_type, source_id, chunk_index, metadata";

/**
 * Build the vector-only search statement (`searchByVector`): nearest neighbours of a caller-supplied
 * embedding, scored `1 - cosine distance`, no keyword/FTS legs.
 *
 * Params: [tenantId, embeddingStr, minScore, limit, ...filters]. Every statement filters
 * `tenant_id = $1`; filter values are bound via `buildFilters` (never interpolated).
 *
 * With `iterative` the score floor sits outside the ordered/limited subquery (a WHERE inside would stop
 * an iterative index scan early) and the final order re-sorts, since relaxed_order may emit rows slightly
 * out of order. `+ 0` keeps the planner from treating the scan's order as already sorted by distance.
 */
export function buildVectorSearchSql(
  p: VectorSearchParams,
  iterative: boolean,
  table = DEFAULT_TABLE,
): { sql: string; params: unknown[] } {
  const source = assertIdentifier(table);
  if (!p.embeddingStr) throw new Error("buildVectorSearchSql requires params.embeddingStr");

  const params: unknown[] = [p.tenantId, p.embeddingStr, p.minScore, p.limit];
  const f = buildFilters(p, params.length + 1);
  params.push(...f.params);

  const sql = iterative
    ? `
SELECT id, content, source_type, source_id, chunk_index, metadata, attributes,
       1 - distance AS score
FROM (
  SELECT ${HIT_COLUMNS}, attributes::text AS attributes,
         embedding <=> $2::vector AS distance
  FROM ${source}
  WHERE tenant_id = $1
    ${f.clause}
  ORDER BY embedding <=> $2::vector
  LIMIT $4
) n
WHERE 1 - distance >= $3
ORDER BY distance + 0, id
`
    : `
SELECT ${HIT_COLUMNS}, attributes::text AS attributes,
       1 - (embedding <=> $2::vector) AS score
FROM ${source}
WHERE tenant_id = $1
  AND 1 - (embedding <=> $2::vector) >= $3
  ${f.clause}
ORDER BY embedding <=> $2::vector
LIMIT $4
`;
  return { sql, params };
}

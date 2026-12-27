import type { HybridSearchParams } from "../types.js";
import { buildFilters } from "./sqlHelpers.js";
import { assertIdentifier, DEFAULT_TABLE } from "./tableName.js";

/**
 * SQL + params for the hybrid search's vector leg (IVFFlat or vchordrq — identical SQL).
 * $1 tenant, $2 embedding, $3 vectorMinScore, $4 candidateLimit; filters numbered from $5.
 *
 * The non-iterative form is the plain query. With an iterative index scan the score floor must sit
 * OUTSIDE the CTE (a WHERE inside would stop the scan early), and relaxed_order may emit slightly
 * unordered rows, so re-sort outside; `+ 0` is needed on Postgres 17+ so the planner can't push the
 * sort back into the index scan.
 */
export function buildHybridVectorLegSql(
  p: HybridSearchParams,
  iterative: boolean,
  table = DEFAULT_TABLE,
): { sql: string; params: unknown[] } {
  const source = assertIdentifier(table);
  const baseParams: unknown[] = [p.tenantId, p.embeddingStr, p.vectorMinScore, p.candidateLimit];
  const f = buildFilters(p, 5);
  const sql = iterative
    ? `
          WITH candidates AS MATERIALIZED (
            SELECT id, content, source_type, source_id, chunk_index, metadata, attributes::text AS attributes,
                   embedding <=> $2::vector AS distance
            FROM ${source}
            WHERE tenant_id = $1
              ${f.clause}
            ORDER BY embedding <=> $2::vector
            LIMIT $4
          )
          SELECT id, content, source_type, source_id, chunk_index, metadata, attributes, 1 - distance AS score
          FROM candidates
          WHERE 1 - distance >= $3
          ORDER BY distance + 0
          LIMIT $4
        `
    : `
          SELECT id, content, source_type, source_id, chunk_index, metadata, attributes::text AS attributes,
                 1 - (embedding <=> $2::vector) as score
          FROM ${source}
          WHERE tenant_id = $1
            AND 1 - (embedding <=> $2::vector) >= $3
            ${f.clause}
          ORDER BY embedding <=> $2::vector
          LIMIT $4
        `;
  return { sql, params: [...baseParams, ...f.params] };
}

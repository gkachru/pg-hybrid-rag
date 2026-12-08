import { ReferenceNotFoundError } from "../errors.js";
import type { RankedCandidate, VectorSearchParams } from "../types.js";
import type { PgContext } from "./pgContext.js";
import { toRankedCandidate } from "./sqlHelpers.js";
import { buildVectorSearchSql } from "./vectorOnlySql.js";
import { buildReferenceVectorSql } from "./vectorRefSql.js";

type SqlBuilder = (p: VectorSearchParams, iterative: boolean) => { sql: string; params: unknown[] };

/** SQL builders, injectable so tests can fake them. */
export interface VectorSqlBuilders {
  vectorOnly: SqlBuilder;
  reference: SqlBuilder;
}

const DEFAULT_BUILDERS: VectorSqlBuilders = {
  vectorOnly: buildVectorSearchSql,
  reference: buildReferenceVectorSql,
};

/**
 * Vector-only or reference-based search. Exactly one of `embeddingStr` / `reference` must be set.
 * The statement runs through `ctx.runTuned` with the vector GUCs so probes / iterative-scan settings
 * apply transaction-locally.
 */
export async function vectorSearch(
  ctx: PgContext,
  p: VectorSearchParams,
  builders: VectorSqlBuilders = DEFAULT_BUILDERS,
): Promise<RankedCandidate[]> {
  const hasEmbedding = p.embeddingStr !== undefined;
  const hasReference = p.reference !== undefined;
  if (hasEmbedding === hasReference) {
    throw new Error("vectorSearch requires exactly one of embeddingStr or reference");
  }
  if (p.embeddingStr !== undefined) ctx.checkEmbedding(p.embeddingStr);

  const { sql, params } = p.reference
    ? builders.reference(p, ctx.iterative)
    : builders.vectorOnly(p, ctx.iterative);
  const gucs = ctx.vectorGucs();

  const rows = await ctx.txProvider.withConnection((client) =>
    ctx.runTuned(client, gucs, sql, params),
  );

  if (p.reference) {
    const refCount = Number(rows[0]?.ref_count ?? 0);
    if (refCount === 0) {
      throw new ReferenceNotFoundError(
        p.reference.sourceType,
        p.reference.sourceId,
        p.reference.chunkIndex,
      );
    }
  }

  return rows
    .filter((row) => row.id != null)
    .map((row) => ({
      ...toRankedCandidate(row),
      ...(row.chunk_index != null ? { chunkIndex: String(row.chunk_index) } : {}),
    }));
}

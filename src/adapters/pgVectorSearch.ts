import { ReferenceNotFoundError } from "../errors.js";
import type { RankedCandidate, VectorSearchParams } from "../types.js";
import type { PgContext } from "./pgContext.js";
import { toRankedCandidate } from "./sqlHelpers.js";
import { buildVectorSearchSql } from "./vectorOnlySql.js";
import { buildReferenceVectorSql } from "./vectorRefSql.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SqlBuilder = (
  p: VectorSearchParams,
  iterative: boolean,
  table?: string,
) => { sql: string; params: unknown[] };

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
  // source_id is a uuid column: a non-UUID id cannot exist, so report it as not found instead of
  // letting Postgres raise a raw cast error.
  if (p.reference && !UUID_RE.test(p.reference.sourceId)) {
    throw new ReferenceNotFoundError(
      p.reference.sourceType,
      p.reference.sourceId,
      p.reference.chunkIndex,
    );
  }

  const { sql, params } = p.reference
    ? builders.reference(p, ctx.iterative, ctx.table)
    : builders.vectorOnly(p, ctx.iterative, ctx.table);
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

  // toRankedCandidate maps chunk_index when present.
  return rows.filter((row) => row.id != null).map(toRankedCandidate);
}

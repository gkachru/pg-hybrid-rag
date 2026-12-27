import type { FtsContext, FtsStrategy, SqlClient } from "../../interfaces.js";
import { buildFtsQuery } from "../../synonymExpander.js";
import type { RankedCandidate } from "../../types.js";
import { buildFilters, SCORE_TIE_BREAK, toRankedCandidate } from "../sqlHelpers.js";
import { assertIdentifier, DEFAULT_TABLE } from "../tableName.js";

/**
 * Default FTS strategy: Postgres tsvector/tsquery with language-aware stemming
 * via rag_fts_config(). Preserves the original PostgresRagDatabase FTS-leg behavior.
 */
export class TsvectorFts implements FtsStrategy {
  readonly supportsAttributeFilters = true;
  readonly supportsCustomTable = true;

  async search(client: SqlClient, ctx: FtsContext): Promise<RankedCandidate[]> {
    const ftsQueryStr = buildFtsQuery(ctx.query, ctx.synonyms);
    // buildFtsQuery is the sole producer of ftsQueryStr, so we infer "this is a
    // tsquery, not free text" from the operators it emits: `|` (synonym OR group),
    // `&` (multi-term AND), and `<->` (phrase match). The phrase case is easy to
    // miss: a multi-word synonym key whose alternatives all collapse to the key
    // itself yields a phrase-only string like "apple <-> watch" with no | or &.
    // That is still a tsquery and must go through to_tsquery — plainto_tsquery
    // would re-tokenize the raw query and AND the tokens, dropping the adjacency
    // the phrase operator encodes. (An empty string sanitizes to none of these,
    // so it correctly falls through to plainto_tsquery(ctx.query) below.)
    const useTsquery =
      ftsQueryStr.includes("|") || ftsQueryStr.includes("&") || ftsQueryStr.includes("<->");

    // base params: $1 tenant, $2 query-string, $3 limit, $4 language -> filters start at $5
    const queryArg = useTsquery ? ftsQueryStr : ctx.query;
    const baseParams: unknown[] = [ctx.tenantId, queryArg, ctx.candidateLimit, ctx.language];
    const f = buildFilters(ctx, 5);
    const tsExpr = useTsquery
      ? "to_tsquery(rag_fts_config($4), $2)"
      : "plainto_tsquery(rag_fts_config($4), $2)";

    const table = assertIdentifier(ctx.store?.table ?? DEFAULT_TABLE);

    // attributes is cast to text above the LIMIT so the cast runs on <= candidateLimit rows.
    const sql = `
          SELECT id, content, source_type, source_id, chunk_index, metadata, attributes::text AS attributes, score
          FROM (
            SELECT id, content, source_type, source_id, chunk_index, metadata, attributes,
                   ts_rank_cd(content_tsvector, ${tsExpr}) as score
            FROM ${table}
            WHERE tenant_id = $1
              AND content_tsvector @@ ${tsExpr}
              ${f.clause}
            ORDER BY ts_rank_cd(content_tsvector, ${tsExpr}) DESC, ${SCORE_TIE_BREAK}
            LIMIT $3
          ) top
          ORDER BY score DESC, ${SCORE_TIE_BREAK}
        `;
    const rows = await client.query<Record<string, unknown>>(sql, [...baseParams, ...f.params]);
    return rows.map(toRankedCandidate);
  }
}

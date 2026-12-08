import { describe, expect, it } from "bun:test";
import { buildHybridVectorLegSql } from "../src/adapters/vectorSql.js";
import type { HybridSearchParams } from "../src/types.js";

// The vector-leg SQL PostgresRagDatabase.hybridSearch issued before this was extracted
// (commit d7e553e), verbatim.
const ORIGINAL_PLAIN = `
          SELECT id, content, source_type, source_id, metadata, attributes::text AS attributes,
                 1 - (embedding <=> $2::vector) as score
          FROM rag_documents
          WHERE tenant_id = $1
            AND 1 - (embedding <=> $2::vector) >= $3
            %FILTERS%
          ORDER BY embedding <=> $2::vector
          LIMIT $4
        `;
const ORIGINAL_ITERATIVE = `
          WITH candidates AS MATERIALIZED (
            SELECT id, content, source_type, source_id, metadata, attributes::text AS attributes,
                   embedding <=> $2::vector AS distance
            FROM rag_documents
            WHERE tenant_id = $1
              %FILTERS%
            ORDER BY embedding <=> $2::vector
            LIMIT $4
          )
          SELECT id, content, source_type, source_id, metadata, attributes, 1 - distance AS score
          FROM candidates
          WHERE 1 - distance >= $3
          ORDER BY distance + 0
          LIMIT $4
        `;

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const withoutChunkIndex = (s: string) => norm(s.replaceAll("chunk_index,", ""));

function params(extra: Partial<HybridSearchParams> = {}): HybridSearchParams {
  return {
    tenantId: "t",
    query: "q",
    embeddingStr: "[1,0]",
    vectorMinScore: 0.8,
    keywordMinScore: 0.3,
    candidateLimit: 20,
    language: "en",
    ...extra,
  } as HybridSearchParams;
}

describe("buildHybridVectorLegSql", () => {
  it("test_hybrid_leg_unchanged: plain form equals the original modulo chunk_index", () => {
    const { sql } = buildHybridVectorLegSql(params(), false);
    expect(withoutChunkIndex(sql)).toBe(norm(ORIGINAL_PLAIN.replace("%FILTERS%", "")));
    expect(sql).toContain("chunk_index");
  });

  it("test_hybrid_leg_unchanged: iterative form equals the original modulo chunk_index", () => {
    const { sql } = buildHybridVectorLegSql(params(), true);
    expect(withoutChunkIndex(sql)).toBe(norm(ORIGINAL_ITERATIVE.replace("%FILTERS%", "")));
    expect(sql).toContain("AS MATERIALIZED");
    expect(sql).toContain("ORDER BY distance + 0");
    // chunk_index is in both select lists (CTE and outer)
    expect(sql.match(/chunk_index/g)?.length).toBe(2);
  });

  it("plain form selects chunk_index once", () => {
    const { sql } = buildHybridVectorLegSql(params(), false);
    expect(sql.match(/chunk_index/g)?.length).toBe(1);
  });

  it("binds tenant, embedding, min score, limit in order", () => {
    expect(buildHybridVectorLegSql(params(), false).params).toEqual(["t", "[1,0]", 0.8, 20]);
  });

  it("test_filters_from_5: filters are numbered from $5 in both forms", () => {
    const p = params({ sourceTypes: ["faq", "doc"], languages: ["en"] });
    for (const iterative of [false, true]) {
      const { sql, params: out } = buildHybridVectorLegSql(p, iterative);
      expect(sql).toContain("source_type = ANY(string_to_array($5::text, ','))");
      expect(sql).toContain("language = ANY(string_to_array($6::text, ','))");
      expect(out).toEqual(["t", "[1,0]", 0.8, 20, "faq,doc", "en"]);
    }
  });

  it("rejects filter values containing a comma", () => {
    expect(() => buildHybridVectorLegSql(params({ sourceTypes: ["a,b"] }), false)).toThrow();
  });
});

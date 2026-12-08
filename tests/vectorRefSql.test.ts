import { describe, expect, it } from "bun:test";
import { buildReferenceVectorSql, MAX_REFERENCE_CHUNKS } from "../src/adapters/vectorRefSql.js";
import type { ReferenceMode, VectorSearchParams } from "../src/types.js";

function params(
  mode: ReferenceMode,
  extra: Partial<VectorSearchParams> = {},
  chunkIndex?: string,
): VectorSearchParams {
  return {
    tenantId: "t",
    reference: { sourceType: "faq", sourceId: "u1", mode, ...(chunkIndex ? { chunkIndex } : {}) },
    excludeSelf: "source",
    limit: 5,
    minScore: 0.3,
    ...extra,
  };
}

describe("buildReferenceVectorSql", () => {
  it("shape and leading params", () => {
    const { sql, params: ps } = buildReferenceVectorSql(params("all"), false);
    expect(ps.slice(0, 3)).toEqual(["t", "faq", "u1"]);
    expect(sql).toContain("ref_count");
    expect(sql).toContain("LEFT JOIN LATERAL");
  });

  it("test_all_max_per_row", () => {
    const { sql } = buildReferenceVectorSql(params("all"), false);
    expect(sql).toContain("FROM scan_ref\n  CROSS JOIN LATERAL");
    expect(sql).toContain("max(n.score) AS score");
    expect(sql).not.toContain("avg(");
  });

  it("test_all_capped_reference_chunks: scans at most MAX_REFERENCE_CHUNKS, in chunk order", () => {
    const { sql } = buildReferenceVectorSql(params("all"), false);
    expect(MAX_REFERENCE_CHUNKS).toBe(20);
    expect(sql).toContain(
      `scan_ref AS (SELECT ref_emb FROM ref ORDER BY length(chunk_index), chunk_index, ref_id LIMIT ${MAX_REFERENCE_CHUNKS})`,
    );
    // ref_count and excludeSelf "chunk" read the uncapped ref CTE.
    expect(sql).toContain("SELECT count(*) AS ref_count FROM ref)");
    const chunkEx = buildReferenceVectorSql(params("all", { excludeSelf: "chunk" }), false);
    expect(chunkEx.sql).toContain("AND id NOT IN (SELECT ref_id FROM ref)");
    // A bound chunk is a single row: no cap CTE. Mean averages every reference chunk: no cap either.
    expect(buildReferenceVectorSql(params("all", {}, "3"), false).sql).not.toContain("scan_ref");
    expect(buildReferenceVectorSql(params("mean"), false).sql).not.toContain("scan_ref");
    expect(buildReferenceVectorSql(params("mean"), false).sql).not.toContain("LIMIT 20");
  });

  it("test_group_by_id_only: scan and group narrow (id, score) rows, wide columns join back", () => {
    for (const iterative of [false, true]) {
      const { sql } = buildReferenceVectorSql(params("all"), iterative);
      expect(sql).toContain("GROUP BY n.id\n");
      expect(sql).not.toContain("GROUP BY n.id,");
      const scan = sql.slice(sql.indexOf("CROSS JOIN LATERAL"), sql.indexOf(") h ON true"));
      for (const wide of ["content", "metadata", "attributes"]) expect(scan).not.toContain(wide);
      expect(sql).toContain("LEFT JOIN rag_documents d ON d.id = h.id AND d.tenant_id = $1");
      expect(sql).toContain("d.attributes::text AS attributes");
      expect(sql).toContain("ORDER BY h.score DESC NULLS LAST, h.id");
    }
  });

  it("test_mean_avg", () => {
    const { sql } = buildReferenceVectorSql(params("mean"), false);
    expect(sql).toContain("qv AS (SELECT avg(ref_emb) AS ref_emb FROM ref)");
    expect(sql).toContain("FROM qv\n  CROSS JOIN LATERAL");
    expect(sql).toContain("<=> qv.ref_emb");
  });

  it("test_first_chunk0", () => {
    const { sql, params: ps } = buildReferenceVectorSql(params("first"), false);
    expect(sql).toContain("AND chunk_index = $4");
    expect(ps.slice(0, 4)).toEqual(["t", "faq", "u1", "0"]);
    expect(ps.slice(4, 6)).toEqual([0.3, 5]);
  });

  it("test_explicit_chunk_bound", () => {
    for (const mode of ["all", "mean", "first"] as const) {
      const { sql, params: ps } = buildReferenceVectorSql(params(mode, {}, "7"), false);
      expect(ps[3]).toBe("7");
      expect(sql).toContain("AND chunk_index = $4");
      expect(sql).not.toContain("qv AS");
    }
  });

  it("no chunk param for all/mean without chunkIndex", () => {
    const { sql, params: ps } = buildReferenceVectorSql(params("all"), false);
    expect(sql).not.toContain("chunk_index = $");
    expect(ps.slice(0, 5)).toEqual(["t", "faq", "u1", 0.3, 5]);
  });

  it("test_exclude_chunk_only", () => {
    const chunk = buildReferenceVectorSql(params("all", { excludeSelf: "chunk" }, "2"), false);
    expect(chunk.sql).toContain("AND id NOT IN (SELECT ref_id FROM ref)");
    expect(chunk.sql).not.toContain("NOT (source_type");
    const source = buildReferenceVectorSql(params("all"), false);
    // IS NOT DISTINCT FROM keeps same-type rows whose source_id is NULL (NOT(NULL) would drop them).
    expect(source.sql).toContain(
      "AND NOT (source_type = $2 AND source_id IS NOT DISTINCT FROM $3::uuid)",
    );
    expect(source.sql).not.toContain("NOT IN (SELECT ref_id");
    const none = buildReferenceVectorSql(params("all", { excludeSelf: undefined }), false);
    expect(none.sql).not.toContain("NOT IN (SELECT ref_id");
    expect(none.sql).not.toContain("NOT (source_type");
  });

  it("test_ref_scoped_by_tenant", () => {
    for (const iterative of [false, true]) {
      const { sql } = buildReferenceVectorSql(params("all"), iterative);
      const stmts = sql.split(/(?:FROM|JOIN) rag_documents/).slice(1);
      // ref CTE, neighbour scan, and the wide-column join-back.
      expect(stmts).toHaveLength(3);
      for (const s of stmts) expect(s).toContain("tenant_id = $1");
      // The ref CTE's own tenant filter precedes its source filters.
      expect(sql.indexOf("tenant_id = $1")).toBeLessThan(sql.indexOf("source_type = $2"));
    }
  });

  it("filters are parameterized after limit", () => {
    const { sql, params: ps } = buildReferenceVectorSql(
      params("all", { sourceTypes: ["a", "b"], languages: ["en"] }),
      false,
    );
    expect(ps.slice(3)).toEqual([0.3, 5, "a,b", "en"]);
    expect(sql).toContain("source_type = ANY(string_to_array($6::text, ','))");
    expect(sql).toContain("language = ANY(string_to_array($7::text, ','))");
  });

  it("rejects comma in filter values", () => {
    expect(() => buildReferenceVectorSql(params("all", { sourceTypes: ["a,b"] }), false)).toThrow(
      "comma",
    );
  });

  it("never interpolates user values into the SQL text", () => {
    const evil = "x'; select 1;--";
    const { sql, params: ps } = buildReferenceVectorSql(
      { ...params("all"), reference: { sourceType: evil, sourceId: evil, mode: "all" } },
      false,
    );
    expect(sql).not.toContain("select 1");
    expect(ps.slice(1, 3)).toEqual([evil, evil]);
  });

  it("iterative: floor outside the ordered subquery, none inside", () => {
    const { sql } = buildReferenceVectorSql(params("all"), true);
    expect(sql).toContain("embedding <=> scan_ref.ref_emb AS distance");
    expect(sql).toContain("WHERE 1 - n.distance >= $4");
    expect(sql).not.toContain("AND 1 - (embedding");
    // Final order re-sorts (relaxed_order may emit slightly out of order), with a stable tie-break.
    expect(sql).toContain("ORDER BY max(1 - n.distance) DESC, n.id");
    const nonIter = buildReferenceVectorSql(params("all"), false);
    expect(nonIter.sql).toContain("AND 1 - (embedding <=> scan_ref.ref_emb) >= $4");
    expect(nonIter.sql).not.toContain("n.distance");
  });

  it("throws without a reference", () => {
    expect(() =>
      buildReferenceVectorSql({ tenantId: "t", limit: 1, minScore: 0, embeddingStr: "[1]" }, false),
    ).toThrow();
  });
});

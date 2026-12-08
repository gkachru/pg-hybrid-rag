import { describe, expect, it } from "bun:test";
import { buildVectorSearchSql } from "../src/adapters/vectorOnlySql.js";
import type { VectorSearchParams } from "../src/types.js";

const base: VectorSearchParams = { tenantId: "t", embeddingStr: "[1,0]", limit: 5, minScore: 0 };

describe("buildVectorSearchSql", () => {
  it("base params and shape", () => {
    const { sql, params } = buildVectorSearchSql(base, false);
    expect(params).toEqual(["t", "[1,0]", 0, 5]);
    expect(sql).toContain("chunk_index");
    expect(sql).toContain("tenant_id = $1");
    expect(sql).toContain("ORDER BY embedding <=> $2::vector");
    expect(sql).toContain("LIMIT $4");
  });

  it("test_requires_embedding", () => {
    expect(() => buildVectorSearchSql({ ...base, embeddingStr: undefined }, false)).toThrow();
    expect(() => buildVectorSearchSql({ ...base, embeddingStr: "" }, true)).toThrow();
  });

  it("test_iterative_form", () => {
    const { sql, params } = buildVectorSearchSql(base, true);
    expect(params).toEqual(["t", "[1,0]", 0, 5]);
    // floor applied outside the limited subquery, with a re-sort
    expect(sql.indexOf("LIMIT $4")).toBeLessThan(sql.indexOf("WHERE 1 - distance >= $3"));
    expect(sql).toContain("ORDER BY distance");
  });

  it("test_filters_appended", () => {
    for (const iterative of [false, true]) {
      const { sql, params } = buildVectorSearchSql(
        { ...base, sourceTypes: ["faq", "doc"], languages: ["en"] },
        iterative,
      );
      expect(params).toEqual(["t", "[1,0]", 0, 5, "faq,doc", "en"]);
      expect(sql).toContain("source_type = ANY(string_to_array($5::text, ','))");
      expect(sql).toContain("language = ANY(string_to_array($6::text, ','))");
      expect(sql).not.toContain("faq");
    }
  });

  it("rejects comma in filter values", () => {
    expect(() => buildVectorSearchSql({ ...base, sourceTypes: ["a,b"] }, false)).toThrow();
  });
});

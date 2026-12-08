import { describe, expect, it } from "bun:test";
import { buildDeleteBatchSql } from "../src/adapters/retentionSql.js";

const base = {
  tenantId: "t",
  sourceTypes: ["news"],
  olderThan: new Date("2026-01-01T00:00:00Z"),
  batchSize: 500,
};

describe("buildDeleteBatchSql", () => {
  it("test_batched_subselect: deletes via a tenant-scoped, ordered, limited sub-select", () => {
    const { sql, params } = buildDeleteBatchSql(base);
    const s = sql.replace(/\s+/g, " ");
    expect(s).toContain("DELETE FROM rag_documents WHERE id IN ( SELECT id FROM rag_documents");
    expect(s).toContain("tenant_id = $1");
    expect(s).toContain("source_type = ANY(string_to_array($2::text, ','))");
    expect(s).toContain("created_at < $3::timestamptz");
    expect(s).toContain("ORDER BY created_at, id LIMIT $4");
    expect(s).toContain("RETURNING id");
    expect(params).toEqual(["t", "news", "2026-01-01T00:00:00.000Z", 500]);
  });

  it("joins multiple source types", () => {
    expect(buildDeleteBatchSql({ ...base, sourceTypes: ["a", "b"] }).params[1]).toBe("a,b");
  });

  it("test_comma_rejected", () => {
    expect(() => buildDeleteBatchSql({ ...base, sourceTypes: ["a,b"] })).toThrow(/comma/);
  });
});

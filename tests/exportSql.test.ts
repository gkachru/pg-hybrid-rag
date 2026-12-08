import { describe, expect, test } from "bun:test";
import { buildExportSql, parseVector } from "../src/adapters/exportSql.js";

const before = new Date("2026-12-01T00:00:00Z");

describe("parseVector", () => {
  test("parses pgvector text", () => {
    expect(parseVector("[1,-0.5,2e-3]")).toEqual([1, -0.5, 0.002]);
    expect(parseVector("[ 1 , 2 ]")).toEqual([1, 2]);
  });
  test("test_parse_rejects_nan", () => {
    for (const bad of ["[1,NaN]", "", "1,2", "[]", "[1,,2]", "[1,Infinity]", "[1,x]"]) {
      expect(() => parseVector(bad)).toThrow();
    }
  });
});

describe("buildExportSql", () => {
  test("base query", () => {
    const { sql, params } = buildExportSql({ tenantId: "t", createdBefore: before, limit: 3 });
    expect(sql).toContain("ORDER BY created_at, id");
    // DateStyle/TimeZone-independent keyset key (UTC ISO-8601, microseconds).
    expect(sql).toContain(
      `to_char(d.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_text`,
    );
    expect(sql).toContain("tenant_id = $1");
    expect(sql).toContain("created_at < $2::timestamptz");
    expect(sql).toContain("LIMIT $3");
    expect(sql).not.toContain("source_type =");
    expect(params).toEqual(["t", "2026-12-01T00:00:00.000Z", 3]);
  });
  test("late projection: only the page's ids are sorted, wide columns are fetched by primary key", () => {
    for (const sourceTypes of [undefined, ["a"], ["a", "b"]]) {
      const { sql } = buildExportSql({
        tenantId: "t",
        createdBefore: before,
        sourceTypes,
        limit: 3,
      });
      const [head, outer] = sql.split(") p\n");
      const inner = head.slice(head.indexOf("FROM ("));
      // The ordered LIMIT scans select ids/keys only; embedding::text and to_char sit outside them.
      expect(head.slice(0, head.indexOf("FROM ("))).toContain("d.embedding::text");
      expect(inner).not.toContain("embedding");
      expect(inner).not.toContain("to_char");
      expect(inner).toContain("SELECT id, created_at FROM rag_documents");
      expect(outer).toContain("JOIN rag_documents d ON d.id = p.id AND d.tenant_id = $1");
      expect(outer).toContain("ORDER BY p.created_at, p.id");
    }
  });
  test("one source type binds an equality predicate (index-orderable), not ANY(array)", () => {
    const { sql, params } = buildExportSql({
      tenantId: "t",
      createdBefore: before,
      sourceTypes: ["faq"],
      limit: 3,
    });
    expect(sql).toContain("source_type = $3");
    expect(sql).not.toContain("string_to_array");
    expect(sql).not.toContain("ANY(");
    expect(sql).not.toContain("UNION ALL");
    expect(params).toEqual(["t", "2026-12-01T00:00:00.000Z", "faq", 3]);
  });
  test("several source types become one ordered LIMIT subquery per type, UNION ALLed", () => {
    const { sql, params } = buildExportSql({
      tenantId: "t",
      createdBefore: before,
      sourceTypes: ["a", "b", "a", "c"],
      limit: 7,
    });
    // Duplicates collapse, so no row can be emitted twice.
    expect(params).toEqual(["t", "2026-12-01T00:00:00.000Z", "a", "b", "c", 7]);
    expect(sql.match(/UNION ALL/g)).toHaveLength(2);
    expect(sql).not.toContain("ANY(");
    for (const n of [3, 4, 5]) expect(sql).toContain(`source_type = $${n}`);
    // Every per-type subquery is ordered and limited on its own.
    expect(sql.match(/ORDER BY created_at, id\s+LIMIT \$6/g)?.length).toBe(4);
  });
  test("test_keyset_after", () => {
    const { sql, params } = buildExportSql({
      tenantId: "t",
      createdBefore: before,
      after: { createdAt: "2026-11-30 10:00:00.123456+00", id: "u1" },
      createdAfter: new Date("2026-11-01T00:00:00Z"),
      sourceTypes: ["a", "b"],
      limit: 5,
    });
    // ::text first: postgres.js serializes timestamptz-typed params via Date (millisecond
    // precision), which would truncate the microsecond keyset key and re-return tied rows.
    expect(sql).toMatch(/\(created_at, id\) > \(\$\d+::text::timestamptz, \$\d+::uuid\)/);
    expect(sql).toContain("created_at >= $");
    expect(sql).toContain("UNION ALL");
    // The keyset predicate is repeated inside every per-type subquery, so each stays in index order.
    expect(sql.match(/\(created_at, id\) > /g)).toHaveLength(2);
    expect(params).toContain("2026-11-30 10:00:00.123456+00");
    expect(params).toContain("u1");
    expect(params).toContain("a");
    expect(params).toContain("b");
    expect(params[params.length - 1]).toBe(5);
    const max = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    expect(max).toBe(params.length);
  });
  test("rejects comma in source type", () => {
    expect(() =>
      buildExportSql({ tenantId: "t", createdBefore: before, sourceTypes: ["a,b"], limit: 1 }),
    ).toThrow();
  });
});

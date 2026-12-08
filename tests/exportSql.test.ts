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
    expect(sql).toContain("created_at::text AS created_at_text");
    expect(sql).toContain("tenant_id = $1");
    expect(sql).toContain("created_at < $2::timestamptz");
    expect(sql).toContain("LIMIT $3");
    expect(params).toEqual(["t", "2026-12-01T00:00:00.000Z", 3]);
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
    expect(sql).toContain("string_to_array(");
    expect(params).toContain("2026-11-30 10:00:00.123456+00");
    expect(params).toContain("u1");
    expect(params).toContain("a,b");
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

import { describe, expect, test } from "bun:test";
import { buildExportSql } from "../src/adapters/exportSql.js";
import { buildDeleteBatchSql } from "../src/adapters/retentionSql.js";
import { buildVectorSearchSql } from "../src/adapters/vectorOnlySql.js";
import { buildReferenceVectorSql } from "../src/adapters/vectorRefSql.js";
import { buildHybridVectorLegSql } from "../src/adapters/vectorSql.js";
import type { HybridSearchParams, ReferenceMode, VectorSearchParams } from "../src/types.js";

const TABLE = "rag_documents_e5";

const hybrid: HybridSearchParams = {
  tenantId: "t",
  embeddingStr: "[1,2]",
  query: "q",
  synonymLookup: new Map(),
  language: "en",
  candidateLimit: 10,
  vectorMinScore: 0.5,
  keywordMinScore: 0.3,
};
const vector: VectorSearchParams = { tenantId: "t", embeddingStr: "[1,2]", limit: 5, minScore: 0 };
const reference = (mode: ReferenceMode, chunkIndex?: string): VectorSearchParams => ({
  tenantId: "t",
  reference: { sourceType: "faq", sourceId: "s", mode, chunkIndex },
  excludeSelf: "chunk",
  limit: 5,
  minScore: 0,
});
const exportParams = { tenantId: "t", createdBefore: new Date(0), limit: 5 };
const retention = { tenantId: "t", sourceTypes: ["faq"], olderThan: new Date(0), batchSize: 5 };

type Build = (table?: string) => { sql: string };

const builders: Record<string, Build> = {
  "export no types": (t) => buildExportSql(exportParams, t),
  "export one type": (t) => buildExportSql({ ...exportParams, sourceTypes: ["a"] }, t),
  "export two types": (t) => buildExportSql({ ...exportParams, sourceTypes: ["a", "b"] }, t),
  retention: (t) => buildDeleteBatchSql(retention, t),
};
for (const iterative of [false, true]) {
  const tag = iterative ? " iterative" : "";
  builders[`hybrid${tag}`] = (t) => buildHybridVectorLegSql(hybrid, iterative, t);
  builders[`vector${tag}`] = (t) => buildVectorSearchSql(vector, iterative, t);
  for (const mode of ["all", "mean", "first"] as const) {
    builders[`reference ${mode}${tag}`] = (t) =>
      buildReferenceVectorSql(reference(mode), iterative, t);
  }
  builders[`reference chunk${tag}`] = (t) =>
    buildReferenceVectorSql(reference("all", "3"), iterative, t);
}

describe("SQL builders take a table", () => {
  test("test_no_default_left", () => {
    for (const [name, build] of Object.entries(builders)) {
      const { sql } = build(TABLE);
      expect({ name, used: sql.includes(TABLE) }).toEqual({ name, used: true });
      expect({ name, leftover: /rag_documents(?!_e5)/.test(sql) }).toEqual({
        name,
        leftover: false,
      });
    }
  });

  test("inlines the table in the statement", () => {
    expect(buildDeleteBatchSql(retention, TABLE).sql).toContain(`DELETE FROM ${TABLE}`);
    expect(buildHybridVectorLegSql(hybrid, false, TABLE).sql).toContain(`FROM ${TABLE}`);
  });

  test("rejects an invalid table name", () => {
    for (const [name, build] of Object.entries(builders)) {
      expect(() => build('x"; DROP'), name).toThrow("Invalid SQL identifier");
    }
  });
});

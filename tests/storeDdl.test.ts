import { describe, expect, it } from "bun:test";
import { BM25_LANGUAGE_GROUPS } from "../src/adapters/fts/bm25LanguageGroups.js";
import type { StoreFeatures } from "../src/config/types.js";
import { StoreError } from "../src/errors.js";
import {
  buildCreateDdl,
  buildFeatureDdl,
  buildRlsDdl,
  buildVectorIndexDdl,
  ivfflatMemoryMb,
  LAYOUT_VERSION,
  listsForRows,
  resolveStoreTable,
  STORE_NAME_PATTERN,
  storeTable,
} from "../src/stores/storeDdl.js";
import { UPGRADES } from "../src/stores/syncStores.js";

const none: StoreFeatures = {
  rls: false,
  forceRls: false,
  cjk: false,
  bm25: false,
  vectorchord: false,
};
const all: StoreFeatures = {
  rls: true,
  forceRls: true,
  cjk: true,
  bm25: true,
  vectorchord: true,
};

const LONG = "a".repeat(30);

function identifiers(sql: string[]): string[] {
  return sql.join("\n").match(/\b(?:rag_documents|rs|trg)_[a-z0-9_]+/g) ?? [];
}

describe("storeTable", () => {
  it("names the table and index prefix", () => {
    expect(storeTable("e5")).toEqual({ table: "rag_documents_e5", indexPrefix: "rs_e5_" });
  });

  it("test_name_rejected", () => {
    for (const name of ["default", "E5", "a".repeat(31), "a-b", "", "1a", "_a"]) {
      expect(() => storeTable(name)).toThrow(StoreError);
      expect(() => buildCreateDdl(name, 384, none)).toThrow(StoreError);
    }
  });
});

describe("resolveStoreTable", () => {
  it("returns rag_documents for the default store, else the store's own table", () => {
    expect(resolveStoreTable("default")).toEqual({
      table: "rag_documents",
      indexPrefix: "idx_rag_",
    });
    expect(resolveStoreTable("e5")).toEqual(storeTable("e5"));
    expect(() => resolveStoreTable("a-b")).toThrow(StoreError);
    expect(STORE_NAME_PATTERN.test("a-b")).toBe(false);
  });
});

describe("LAYOUT_VERSION", () => {
  it("is the highest upgrade version, or 1 without upgrades", () => {
    expect(LAYOUT_VERSION).toBe(Math.max(1, ...UPGRADES.map((u) => u.version)));
  });
});

describe("buildCreateDdl", () => {
  it("creates the table with the final column layout", () => {
    const [create] = buildCreateDdl("e5", 384, none);
    expect(create).toContain("CREATE TABLE rag_documents_e5");
    expect(create).toContain("vector(384)");
    const columns = create
      .split("\n")
      .slice(1, -1)
      .map((line) => line.trim().split(" ")[0]);
    expect(columns).toEqual([
      "id",
      "tenant_id",
      "source_type",
      "source_id",
      "chunk_index",
      "content",
      "language",
      "embedding",
      "metadata",
      "created_at",
      "content_tsvector",
      "content_normalized",
      "attributes",
    ]);
  });

  it("builds the trigger and every non-vector index, and no optional feature", () => {
    const sql = buildCreateDdl("e5", 384, none).join("\n");
    expect(sql).toContain("EXECUTE FUNCTION rag_documents_tsvector_trigger()");
    expect(sql).toContain("CREATE TRIGGER trg_rag_documents_e5_tsvector");
    const indexes = [...sql.matchAll(/INDEX (?:IF NOT EXISTS )?(\w+)/g)].map((m) => m[1]);
    expect(indexes.sort()).toEqual([
      "rs_e5_attributes",
      "rs_e5_content_fts",
      "rs_e5_content_normalized_trgm",
      "rs_e5_source",
      "rs_e5_source_created",
      "rs_e5_tenant",
      "rs_e5_tenant_created",
    ]);
    expect(sql).not.toMatch(/ivfflat|vchordrq|bm25|bigm|ROW LEVEL|content_stemmed/);
  });

  it("test_dimensions_range", () => {
    for (const dimensions of [0, 2001, 1.5, Number.NaN]) {
      expect(() => buildCreateDdl("e5", dimensions, none)).toThrow(StoreError);
    }
    expect(buildCreateDdl("e5", 1, none)[0]).toContain("vector(1)");
    expect(buildCreateDdl("e5", 2000, none)[0]).toContain("vector(2000)");
  });

  it("includes the feature DDL", () => {
    const sql = buildCreateDdl("e5", 384, all);
    const feature = buildFeatureDdl(storeTable("e5"), all);
    expect(sql.slice(-feature.length)).toEqual(feature);
  });

  it("test_longest_index_name_fits", () => {
    const target = storeTable(LONG);
    const sql = [...buildCreateDdl(LONG, 384, all), ...buildVectorIndexDdl(target, all, 100)];
    sql.push(...buildVectorIndexDdl(target, none, 100));
    const names = identifiers(sql);
    expect(names).toContain(`rs_${LONG}_content_normalized_trgm`);
    expect(names).toContain(`rag_documents_${LONG}_tenant_isolation`);
    for (const name of names) expect(Buffer.byteLength(name)).toBeLessThanOrEqual(63);
  });
});

describe("buildRlsDdl", () => {
  it("enables, recreates the 022 policy, and forces on request", () => {
    expect(buildRlsDdl("rag_documents_e5", true)).toEqual([
      "ALTER TABLE rag_documents_e5 ENABLE ROW LEVEL SECURITY",
      "DROP POLICY IF EXISTS rag_documents_e5_tenant_isolation ON rag_documents_e5",
      "CREATE POLICY rag_documents_e5_tenant_isolation ON rag_documents_e5\n  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)",
      "ALTER TABLE rag_documents_e5 FORCE ROW LEVEL SECURITY",
    ]);
    expect(buildRlsDdl("rag_documents_e5", false)).toHaveLength(3);
  });

  it("rejects an unsafe identifier", () => {
    expect(() => buildRlsDdl("x; DROP TABLE y", false)).toThrow(/identifier/i);
  });
});

describe("buildFeatureDdl", () => {
  it("is empty without features", () => {
    expect(buildFeatureDdl(storeTable("e5"), none)).toEqual([]);
    expect(buildFeatureDdl(storeTable("e5"), { ...none, vectorchord: true })).toEqual([]);
  });

  it("test_rls_before_other_features", () => {
    const sql = buildFeatureDdl(storeTable("e5"), all);
    const rls = buildRlsDdl("rag_documents_e5", true);
    expect(sql.slice(0, rls.length)).toEqual(rls);
    expect(sql.length).toBeGreaterThan(rls.length);
  });

  it("is idempotent", () => {
    for (const stmt of buildFeatureDdl(storeTable("e5"), all)) {
      if (stmt.startsWith("CREATE INDEX")) expect(stmt).toContain("IF NOT EXISTS");
      if (stmt.startsWith("DROP")) expect(stmt).toContain("IF EXISTS");
    }
  });

  it("builds BM25 partial indexes from the language groups", () => {
    const sql = buildFeatureDdl(storeTable("e5"), { ...none, bm25: true });
    expect(sql).toHaveLength(BM25_LANGUAGE_GROUPS.length + 1);
    expect(sql[0]).toBe(
      "CREATE INDEX IF NOT EXISTS rs_e5_bm25_en ON rag_documents_e5 USING bm25(content_normalized)\n  WITH (text_config='english') WHERE language IN ('en', 'en-US', 'en-IN')",
    );
    const last = sql[sql.length - 1];
    expect(last).toContain("rs_e5_bm25_simple");
    expect(last).toContain("text_config='simple'");
    expect(last).toContain("language NOT IN ('en', 'en-US'");
  });

  it("builds the bigm index on raw content", () => {
    expect(buildFeatureDdl(storeTable("e5"), { ...none, cjk: true })).toEqual([
      "CREATE INDEX IF NOT EXISTS rs_e5_content_bigm ON rag_documents_e5 USING GIN (content gin_bigm_ops)",
    ]);
  });

  it("rejects an unsafe table or prefix", () => {
    expect(() => buildFeatureDdl({ table: "a b", indexPrefix: "rs_" }, all)).toThrow();
    expect(() =>
      buildFeatureDdl({ table: "t", indexPrefix: "a-b_" }, { ...none, cjk: true }),
    ).toThrow();
  });
});

describe("vector index", () => {
  it("uses ivfflat with lists, or vchordrq without", () => {
    const target = storeTable("e5");
    expect(buildVectorIndexDdl(target, none, 250)).toEqual([
      "CREATE INDEX IF NOT EXISTS rs_e5_embedding_ivfflat ON rag_documents_e5 USING ivfflat (embedding vector_cosine_ops)\n  WITH (lists = 250)",
    ]);
    expect(buildVectorIndexDdl(target, { ...none, vectorchord: true }, 250)).toEqual([
      "CREATE INDEX IF NOT EXISTS rs_e5_embedding_vchordrq ON rag_documents_e5 USING vchordrq (embedding vector_cosine_ops)",
    ]);
  });

  it("rejects a non-positive or non-integer lists value", () => {
    for (const lists of [0, -1, 1.5, Number.NaN]) {
      expect(() => buildVectorIndexDdl(storeTable("e5"), none, lists)).toThrow();
    }
  });

  // The figures pgvector 0.8.7 itself reports ("memory required is N MB")
  it("computes the memory the ivfflat build asks for", () => {
    for (const [dimensions, lists, mb] of [
      [384, 100, 20],
      [384, 1000, 273],
      [1536, 100, 65],
      [2000, 150, 86],
    ]) {
      expect(ivfflatMemoryMb(dimensions, lists)).toBe(mb);
    }
  });

  it("sizes lists from the row count", () => {
    expect(listsForRows(0)).toBe(100);
    expect(listsForRows(5000)).toBe(100);
    expect(listsForRows(250_500)).toBe(251);
    expect(listsForRows(1_000_000)).toBe(1000);
    expect(listsForRows(4_000_000)).toBe(2000);
  });
});

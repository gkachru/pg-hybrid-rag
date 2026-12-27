import { describe, expect, it } from "bun:test";
import { Bm25Fts } from "../src/adapters/fts/Bm25Fts.js";
import { bm25IndexName } from "../src/adapters/fts/bm25LanguageGroups.js";
import { TsvectorFts } from "../src/adapters/fts/TsvectorFts.js";
import type { FtsStrategy, SqlClient } from "../src/interfaces.js";

async function sqlFor(fts: FtsStrategy, store?: { table: string; indexPrefix: string }) {
  const calls: string[] = [];
  const client: SqlClient = {
    query: async <T>(sql: string): Promise<T[]> => {
      calls.push(sql);
      return [] as T[];
    },
  };
  await fts.search(client, {
    tenantId: "t1",
    query: "phones",
    synonyms: new Map(),
    language: "th",
    candidateLimit: 10,
    store,
  });
  return calls;
}

const store = { table: "rag_documents_e5", indexPrefix: "rs_e5_" };

describe("FTS strategies with a custom table", () => {
  it("declare supportsCustomTable", () => {
    for (const fts of [new TsvectorFts(), new Bm25Fts()] as FtsStrategy[]) {
      expect(fts.supportsCustomTable).toBe(true);
    }
  });

  it("test_fts_custom_table", async () => {
    const [sql] = await sqlFor(new TsvectorFts(), store);
    expect(sql).toContain("FROM rag_documents_e5\n");
  });

  it("test_bm25_custom_index", async () => {
    const [sql] = await sqlFor(new Bm25Fts(), store);
    expect(sql).toContain("FROM rag_documents_e5\n");
    expect(sql).toContain("to_bm25query($2, 'rs_e5_bm25_simple')");
    expect(sql).not.toContain("idx_rag_");
  });

  it("names BM25 indexes by prefix", () => {
    expect(bm25IndexName("fr-FR")).toBe("idx_rag_bm25_fr");
    expect(bm25IndexName("th", "rs_e5_")).toBe("rs_e5_bm25_simple");
  });

  it("rejects unsafe table names and prefixes before querying", async () => {
    for (const fts of [new TsvectorFts(), new Bm25Fts()]) {
      await expect(sqlFor(fts, { ...store, table: "a; DROP TABLE b" })).rejects.toThrow(
        "Invalid SQL identifier",
      );
    }
    await expect(sqlFor(new Bm25Fts(), { ...store, indexPrefix: "x'_" })).rejects.toThrow(
      "Invalid SQL identifier",
    );
  });
});

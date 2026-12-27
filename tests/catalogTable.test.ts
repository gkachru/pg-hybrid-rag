import { describe, expect, it } from "bun:test";
import { CachingMetadataCatalog } from "../src/adapters/CachingMetadataCatalog.js";
import type { SqlClient, TransactionProvider } from "../src/interfaces.js";

async function sqlFor(table?: string): Promise<string[]> {
  const sql: string[] = [];
  const client: SqlClient = {
    query: (async (text: string) => {
      sql.push(text);
      return [];
    }) as SqlClient["query"],
  };
  const txProvider: TransactionProvider = { withConnection: async (fn) => fn(client) };
  await new CachingMetadataCatalog({ txProvider, table }).describe("t1");
  return sql;
}

describe("CachingMetadataCatalog table option", () => {
  it("test_catalog_custom_table", async () => {
    const base = await sqlFor();
    const custom = await sqlFor("rag_documents_bge_m3");
    expect(custom).toHaveLength(3);
    for (const i of [0, 1]) {
      expect(base[i]).toContain("FROM rag_documents\n");
      expect(custom[i]).toBe(
        base[i]?.replace("FROM rag_documents\n", "FROM rag_documents_bge_m3\n") as string,
      );
    }
    expect(custom[2]).toBe(base[2] as string);
  });

  it("rejects an invalid table name in the constructor", () => {
    const txProvider: TransactionProvider = {
      withConnection: async () => {
        throw new Error("unused");
      },
    };
    for (const table of ["x; DROP TABLE y", ""]) {
      expect(() => new CachingMetadataCatalog({ txProvider, table })).toThrow(
        "Invalid SQL identifier",
      );
    }
  });
});

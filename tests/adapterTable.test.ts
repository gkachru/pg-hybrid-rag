import { describe, expect, test } from "bun:test";
import { Bm25Fts } from "../src/adapters/fts/Bm25Fts.js";
import { TsvectorFts } from "../src/adapters/fts/TsvectorFts.js";
import {
  PostgresRagDatabase,
  type PostgresRagDatabaseOptions,
} from "../src/adapters/PostgresRagDatabase.js";
import type { FtsContext, FtsStrategy, SqlClient, TransactionProvider } from "../src/interfaces.js";
import type { HybridSearchParams } from "../src/types.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const SOURCE = "22222222-2222-4222-8222-222222222222";
const TABLE = "rag_documents_e5";

function capture() {
  const sql: string[] = [];
  let connections = 0;
  const tx: TransactionProvider = {
    withConnection<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
      connections++;
      return fn({
        async query<R>(text: string): Promise<R[]> {
          sql.push(text);
          return (text.includes("ref_count") ? [{ ref_count: 1 }] : []) as R[];
        },
      });
    },
  };
  return { tx, sql, connections: () => connections };
}

/** Statements that read or write a documents table. */
const dataSql = (sql: string[]) => sql.filter((s) => /\b(FROM|INTO)\s+rag_/.test(s));

const hybrid = (extra: Partial<HybridSearchParams> = {}): HybridSearchParams => ({
  tenantId: TENANT,
  embeddingStr: "[0.1,0.2]",
  query: "phone price",
  synonymLookup: new Map(),
  language: "en",
  candidateLimit: 20,
  vectorMinScore: 0.8,
  keywordMinScore: 0.3,
  ...extra,
});

const chunk = {
  sourceType: "faq",
  sourceId: SOURCE,
  chunkIndex: "0",
  content: "c",
  contentNormalized: "c",
  language: "en",
  embedding: [0.1, 0.2],
  metadata: "{}",
};

const methods: Array<[string, (db: PostgresRagDatabase) => Promise<unknown>]> = [
  ["hybrid", (db) => db.hybridSearch(hybrid())],
  ["hybrid cjk", (db) => db.hybridSearch(hybrid({ language: "zh", query: "手机价格" }))],
  [
    "vector",
    (db) => db.vectorSearch({ tenantId: TENANT, limit: 5, minScore: 0, embeddingStr: "[0.1,0.2]" }),
  ],
  [
    "reference",
    (db) =>
      db.vectorSearch({
        tenantId: TENANT,
        limit: 5,
        minScore: 0,
        reference: { sourceType: "faq", sourceId: SOURCE, mode: "all" },
      }),
  ],
  ["insert", (db) => db.insertChunks(TENANT, [chunk])],
  ["replace", (db) => db.replaceSource(TENANT, "faq", SOURCE, [chunk])],
  ["delete", (db) => db.deleteBySource(TENANT, "faq", SOURCE)],
  [
    "retention",
    (db) =>
      db.deleteOlderThan({
        tenantId: TENANT,
        sourceTypes: ["faq"],
        olderThan: new Date("2026-01-01T00:00:00Z"),
        batchSize: 10,
      }),
  ],
  [
    "export",
    (db) =>
      db.exportVectors({
        tenantId: TENANT,
        createdBefore: new Date("2026-02-01T00:00:00Z"),
        limit: 5,
      }),
  ],
];

const unsupported: FtsStrategy = { search: async () => [] };

describe("core layering", () => {
  test("test_interfaces_import_no_adapter", async () => {
    const source = await Bun.file(new URL("../src/interfaces.ts", import.meta.url)).text();
    expect(source).not.toMatch(/from "\.\/adapters\//);
  });
});

describe("PostgresRagDatabase table option", () => {
  test("test_fts_unsupported_refused", () => {
    const { tx, connections } = capture();
    expect(
      () => new PostgresRagDatabase(tx, { table: TABLE, indexPrefix: "rs_e5_", fts: unsupported }),
    ).toThrow(/supportsCustomTable/);
    expect(connections()).toBe(0);
    expect(() => new PostgresRagDatabase(tx, { fts: unsupported })).not.toThrow();
    expect(
      () => new PostgresRagDatabase(tx, { table: "rag_documents", fts: unsupported }),
    ).not.toThrow();
  });

  test("test_custom_table_needs_index_prefix", () => {
    const { tx, connections } = capture();
    expect(() => new PostgresRagDatabase(tx, { table: TABLE })).toThrow(/indexPrefix/);
    expect(() => new PostgresRagDatabase(tx, { indexPrefix: "rs_e5_" })).toThrow(/indexPrefix/);
    expect(() => new PostgresRagDatabase(tx, { indexPrefix: "idx_rag_" })).not.toThrow();
    expect(connections()).toBe(0);
  });

  test("test_bad_table_refused", () => {
    const { tx } = capture();
    const bad: PostgresRagDatabaseOptions[] = [
      { table: 'x"; DROP TABLE y' },
      { table: "" },
      { table: TABLE, indexPrefix: "Bad-" },
      { indexPrefix: "a b" },
    ];
    for (const options of bad) {
      expect(() => new PostgresRagDatabase(tx, options)).toThrow(/Invalid SQL identifier/);
    }
  });

  test("test_default_ctx_has_no_store", async () => {
    const seen: FtsContext[] = [];
    const fts: FtsStrategy = {
      supportsCustomTable: true,
      async search(_client, ctx) {
        seen.push(ctx);
        return [];
      },
    };
    const { tx } = capture();
    await new PostgresRagDatabase(tx, { fts }).hybridSearch(hybrid());
    await new PostgresRagDatabase(tx, { fts, table: "rag_documents" }).hybridSearch(hybrid());
    await new PostgresRagDatabase(tx, { fts, table: TABLE, indexPrefix: "rs_e5_" }).hybridSearch(
      hybrid(),
    );
    expect(seen.map((c) => "store" in c)).toEqual([false, false, true]);
    expect(seen[2]?.store).toEqual({ table: TABLE, indexPrefix: "rs_e5_" });
  });

  for (const fts of [new TsvectorFts(), new Bm25Fts()]) {
    test(`test_every_method_uses_table ${fts.constructor.name}`, async () => {
      for (const [name, run] of methods) {
        const { tx, sql } = capture();
        await run(
          new PostgresRagDatabase(tx, { table: TABLE, indexPrefix: "rs_e5_", cjk: true, fts }),
        );
        const statements = dataSql(sql);
        expect({ name, any: statements.length > 0 }).toEqual({ name, any: true });
        for (const s of statements) {
          expect(s).toContain(TABLE);
          expect(s).not.toMatch(/rag_documents(?!_e5)/);
        }
        if (name.startsWith("hybrid")) expect(statements).toHaveLength(3);
      }
    });
  }
});

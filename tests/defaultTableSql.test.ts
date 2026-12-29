/**
 * The SQL (text and params) that 0.7.5 sends for the default table, recorded in
 * fixtures/sql-0.7.5.json from the unmodified adapters. Clients without the new options must see no
 * change, so this test must keep passing without re-recording. Changed on purpose since: the
 * iterative vector-only search sorts by `distance + 0` (it could return rows out of order).
 *
 * Re-record only when a change to the default-table SQL is intended:
 *   RECORD_SQL_BASELINE=1 bun test tests/defaultTableSql.test.ts
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CachingMetadataCatalog } from "../src/adapters/CachingMetadataCatalog.js";
import { Bm25Fts } from "../src/adapters/fts/Bm25Fts.js";
import { TsvectorFts } from "../src/adapters/fts/TsvectorFts.js";
import {
  PostgresRagDatabase,
  type PostgresRagDatabaseOptions,
} from "../src/adapters/PostgresRagDatabase.js";
import type { SqlClient, TransactionProvider } from "../src/interfaces.js";
import { validateFilter } from "../src/metadata/filterSchema.js";
import type { HybridSearchParams, VectorSearchParams } from "../src/types.js";

const RECORD = process.env.RECORD_SQL_BASELINE === "1";
const FIXTURE = join(import.meta.dir, "fixtures", "sql-0.7.5.json");

const TENANT = "11111111-1111-4111-8111-111111111111";
const SOURCE = "22222222-2222-4222-8222-222222222222";

interface Query {
  sql: string;
  params: unknown[];
}
/** One entry per withConnection call, in call order: stable although hybrid legs run in parallel. */
type Connections = Query[][];

function capture(): { tx: TransactionProvider; log: Connections } {
  const log: Connections = [];
  const tx: TransactionProvider = {
    withConnection<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
      const queries: Query[] = [];
      log.push(queries);
      return fn({
        async query<R>(sql: string, params: unknown[]): Promise<R[]> {
          queries.push({ sql, params: structuredClone(params) });
          // Reference searches throw unless the reference was found.
          return (sql.includes("ref_count") ? [{ ref_count: 1 }] : []) as R[];
        },
      });
    },
  };
  return { tx, log };
}

async function record(
  options: PostgresRagDatabaseOptions,
  run: (db: PostgresRagDatabase) => Promise<unknown>,
): Promise<Connections> {
  const { tx, log } = capture();
  await run(new PostgresRagDatabase(tx, options));
  return log;
}

function attributeFilter() {
  const result = validateFilter({
    and: [
      { key: "brand", op: "equals", value: "Acme", type: "string" },
      { not: { ns: "shop", key: "price", op: "gt", value: 10, type: "number" } },
    ],
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.filter;
}

const filters = () => ({
  sourceTypes: ["faq", "article"],
  sourceIds: [SOURCE],
  languages: ["en", "ar"],
  attributeFilter: attributeFilter(),
});

const hybrid = (extra: Partial<HybridSearchParams> = {}): HybridSearchParams => ({
  tenantId: TENANT,
  embeddingStr: "[0.1,0.2,0.3]",
  query: "phone price",
  synonymLookup: new Map(),
  language: "en",
  candidateLimit: 20,
  vectorMinScore: 0.8,
  keywordMinScore: 0.3,
  ...extra,
});

const synonyms = () => new Map([["en", new Map([["phone", ["mobile"]]])]]);

const vector = (extra: Partial<VectorSearchParams>): VectorSearchParams => ({
  tenantId: TENANT,
  limit: 5,
  minScore: 0.5,
  ...extra,
});

const reference = (mode: "all" | "mean" | "first", chunkIndex?: string) => ({
  sourceType: "faq",
  sourceId: SOURCE,
  mode,
  ...(chunkIndex === undefined ? {} : { chunkIndex }),
});

const chunk = (i: number) => ({
  sourceType: "faq",
  sourceId: SOURCE,
  chunkIndex: String(i),
  content: `content ${i}`,
  contentNormalized: `content ${i}`,
  language: "en",
  embedding: [0.1, 0.2, 0.3],
  metadata: "{}",
  ...(i === 0 ? { attributes: '[{"ns":"global","k":"brand"}]' } : {}),
});

async function captureAll(): Promise<Record<string, Connections>> {
  const out: Record<string, Connections> = {};
  const iterativeScan = { ivfflatIterativeScan: "relaxed_order" } as const;

  for (const manageTransaction of [true, false]) {
    const tag = `manageTransaction=${manageTransaction}`;
    const add = async (
      name: string,
      options: PostgresRagDatabaseOptions,
      run: (db: PostgresRagDatabase) => Promise<unknown>,
    ) => {
      out[`${name} ${tag}`] = await record({ manageTransaction, ...options }, run);
    };

    await add("hybrid tsvector", { fts: new TsvectorFts() }, (db) => db.hybridSearch(hybrid()));
    await add("hybrid tsvector filters synonyms", {}, (db) =>
      db.hybridSearch(hybrid({ ...filters(), synonymLookup: synonyms() })),
    );
    await add("hybrid iterative filters", iterativeScan, (db) =>
      db.hybridSearch(hybrid(filters())),
    );
    await add("hybrid cjk bigm", { cjk: true }, (db) =>
      db.hybridSearch(hybrid({ language: "zh", query: "手机价格" })),
    );
    await add("hybrid cjk bigm filters iterative", { cjk: true, ...iterativeScan }, (db) =>
      db.hybridSearch(hybrid({ ...filters(), language: "ja", query: "携帯電話" })),
    );
    await add("hybrid bm25 own index", { fts: new Bm25Fts() }, (db) =>
      db.hybridSearch(hybrid({ language: "fr-FR" })),
    );
    await add("hybrid bm25 simple index filters synonyms", { fts: new Bm25Fts() }, (db) =>
      db.hybridSearch(hybrid({ ...filters(), language: "ar", synonymLookup: synonyms() })),
    );

    for (const [label, options] of [
      ["", {}],
      [" iterative", iterativeScan],
    ] as const) {
      await add(`vector embedding${label}`, options, (db) =>
        db.vectorSearch(vector({ embeddingStr: "[0.1,0.2,0.3]" })),
      );
      await add(`vector embedding filters${label}`, options, (db) =>
        db.vectorSearch(vector({ embeddingStr: "[0.1,0.2,0.3]", ...filters() })),
      );
      for (const mode of ["all", "mean", "first"] as const) {
        await add(`vector reference ${mode}${label}`, options, (db) =>
          db.vectorSearch(vector({ reference: reference(mode) })),
        );
        await add(`vector reference ${mode} filters excludeSource${label}`, options, (db) =>
          db.vectorSearch(
            vector({ reference: reference(mode), excludeSelf: "source", ...filters() }),
          ),
        );
      }
      await add(`vector reference chunk excludeChunk${label}`, options, (db) =>
        db.vectorSearch(vector({ reference: reference("all", "3"), excludeSelf: "chunk" })),
      );
    }

    await add("insert", {}, (db) => db.insertChunks(TENANT, [chunk(0), chunk(1)]));
    await add("replace", {}, (db) => db.replaceSource(TENANT, "faq", SOURCE, [chunk(0), chunk(1)]));
    await add("replace empty", {}, (db) => db.replaceSource(TENANT, "faq", SOURCE, []));
    await add("delete", {}, (db) => db.deleteBySource(TENANT, "faq", SOURCE));
    await add("retention", {}, (db) =>
      db.deleteOlderThan({
        tenantId: TENANT,
        sourceTypes: ["faq", "article"],
        olderThan: new Date("2026-01-01T00:00:00.000Z"),
        batchSize: 100,
      }),
    );

    const window = {
      tenantId: TENANT,
      createdBefore: new Date("2026-02-01T00:00:00.000Z"),
      limit: 50,
    };
    await add("export no types", {}, (db) => db.exportVectors(window));
    await add("export one type", {}, (db) => db.exportVectors({ ...window, sourceTypes: ["faq"] }));
    await add("export two types after cursor", {}, (db) =>
      db.exportVectors({
        ...window,
        sourceTypes: ["faq", "article"],
        createdAfter: new Date("2026-01-01T00:00:00.000Z"),
        after: { createdAt: "2026-01-15T00:00:00.123456Z", id: SOURCE },
      }),
    );
  }

  const { tx, log } = capture();
  const catalog = new CachingMetadataCatalog({ txProvider: tx });
  await catalog.describe(TENANT);
  await catalog.register(TENANT, [
    { key: "brand", description: "Brand name", type: "string", allowedValues: ["Acme"] },
  ]);
  await catalog.unregister(TENANT, [{ key: "brand" }]);
  out.catalog = log;

  return out;
}

describe("default table SQL", () => {
  test("test_default_sql_identical", async () => {
    // Round-trip so the comparison sees exactly what a JSON fixture can hold.
    const captured = JSON.parse(JSON.stringify(await captureAll()));
    if (RECORD) writeFileSync(FIXTURE, `${JSON.stringify(captured, null, 2)}\n`);
    expect(existsSync(FIXTURE)).toBe(true);
    const expected = JSON.parse(readFileSync(FIXTURE, "utf8"));
    expect(Object.keys(captured)).toEqual(Object.keys(expected));
    for (const name of Object.keys(expected)) {
      expect({ name, connections: captured[name] }).toStrictEqual({
        name,
        connections: expected[name],
      });
    }
  });
});

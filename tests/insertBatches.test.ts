import { describe, expect, test } from "bun:test";
import { PostgresRagDatabase } from "../src/adapters/PostgresRagDatabase.js";
import type { SqlClient, TransactionProvider } from "../src/interfaces.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
/** 10 parameters per chunk against Postgres' 65535 per statement. */
const MAX_PER_STATEMENT = 6553;

interface Call {
  sql: string;
  params: unknown[];
}

/** Records every statement; the `failOnInsert`th INSERT throws. */
function recordingTx(failOnInsert = 0) {
  const calls: Call[] = [];
  let inserts = 0;
  const client: SqlClient = {
    async query<T>(sql: string, params: unknown[]): Promise<T[]> {
      calls.push({ sql: sql.trim(), params });
      if (sql.startsWith("INSERT") && ++inserts === failOnInsert) throw new Error("insert boom");
      return [] as T[];
    },
  };
  const tx: TransactionProvider = {
    withConnection: <T>(fn: (c: SqlClient) => Promise<T>) => fn(client),
  };
  const verbs = () => calls.map((c) => c.sql.split(" ")[0]);
  const inserted = () => calls.filter((c) => c.sql.startsWith("INSERT"));
  return { tx, calls, verbs, inserted };
}

const chunks = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    sourceType: "faq",
    sourceId: "doc-1",
    chunkIndex: String(i),
    content: "c",
    contentNormalized: "c",
    language: "en",
    embedding: [0.1, 0.2],
    metadata: "{}",
  }));

/** Chunk indexes bound across the INSERTs, in order. */
const boundIndexes = (inserts: Call[]) =>
  inserts.flatMap((c) => c.params.filter((_, i) => i % 10 === 3));

type Write = (db: PostgresRagDatabase, n: number) => Promise<void>;
const insert: Write = (db, n) => db.insertChunks(TENANT, chunks(n));
const replace: Write = (db, n) => db.replaceSource(TENANT, "faq", "doc-1", chunks(n));

describe("insert batching", () => {
  test("test_max_single_statement", async () => {
    const one = recordingTx();
    await insert(new PostgresRagDatabase(one.tx), MAX_PER_STATEMENT);
    expect(one.verbs()).toEqual(["INSERT"]);

    const two = recordingTx();
    await replace(new PostgresRagDatabase(two.tx), MAX_PER_STATEMENT);
    expect(two.verbs()).toEqual(["BEGIN", "DELETE", "INSERT", "COMMIT"]);
  });

  test("test_insert_over_limit_split_in_one_transaction", async () => {
    const r = recordingTx();
    await insert(new PostgresRagDatabase(r.tx), 14000);
    expect(r.verbs()).toEqual(["BEGIN", "INSERT", "INSERT", "INSERT", "COMMIT"]);
    for (const c of r.inserted()) {
      expect(c.params.length).toBeLessThanOrEqual(65535);
      // Placeholders restart in every statement and match its parameters.
      expect(c.sql).toContain("VALUES ($1, $2,");
      expect(c.sql).toContain(`$${c.params.length}::text::jsonb)`);
      expect(c.sql).not.toContain(`$${c.params.length + 1}`);
    }
    expect(boundIndexes(r.inserted())).toEqual(chunks(14000).map((c) => c.chunkIndex));
  });

  test("test_replace_over_limit_keeps_one_transaction", async () => {
    const r = recordingTx();
    await replace(new PostgresRagDatabase(r.tx), MAX_PER_STATEMENT + 1);
    expect(r.verbs()).toEqual(["BEGIN", "DELETE", "INSERT", "INSERT", "COMMIT"]);
    expect(boundIndexes(r.inserted())).toHaveLength(MAX_PER_STATEMENT + 1);
  });

  test("test_failed_later_batch_rolls_back", async () => {
    for (const write of [insert, replace]) {
      const r = recordingTx(2);
      await expect(write(new PostgresRagDatabase(r.tx), 7000)).rejects.toThrow("insert boom");
      expect(r.verbs().at(-1)).toBe("ROLLBACK");
      expect(r.verbs()).not.toContain("COMMIT");
    }
  });

  test("test_ambient_transaction_gets_no_control_statements", async () => {
    for (const write of [insert, replace]) {
      const r = recordingTx(2);
      const db = new PostgresRagDatabase(r.tx, { manageTransaction: false });
      await expect(write(db, 7000)).rejects.toThrow("insert boom");
      expect(r.inserted()).toHaveLength(2);
      for (const verb of ["BEGIN", "COMMIT", "ROLLBACK"]) expect(r.verbs()).not.toContain(verb);
    }
  });
});

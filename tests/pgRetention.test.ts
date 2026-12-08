import { describe, expect, it } from "bun:test";
import type { PgContext } from "../src/adapters/pgContext.js";
import { deleteOlderThan } from "../src/adapters/pgRetention.js";
import type { SqlClient } from "../src/interfaces.js";

const DEL = "DELETE ... RETURNING id";
const fakeBuild = () => ({ sql: DEL, params: ["t"] });
const p = { tenantId: "t", sourceTypes: ["news"], olderThan: new Date(0), batchSize: 500 };

function makeCtx(
  query: SqlClient["query"],
  manageTransaction: boolean,
  onConn: () => void,
): PgContext {
  return {
    txProvider: {
      withConnection: (fn) => {
        onConn();
        return fn({ query });
      },
    },
    manageTransaction,
    runTuned: async () => [],
    vectorGucs: () => [],
    iterative: false,
    checkEmbedding: () => {},
  };
}

function setup(batches: number[], manageTransaction = true) {
  const log: string[] = [];
  let conns = 0;
  let b = 0;
  const query = async <T>(sql: string): Promise<T[]> => {
    log.push(sql);
    if (sql.startsWith("DELETE")) {
      const n = batches[b++] ?? 0;
      return Array.from({ length: n }, (_, i) => ({ id: String(i) })) as T[];
    }
    return [];
  };
  const ctx = makeCtx(query, manageTransaction, () => {
    conns++;
  });
  return { ctx, log, conns: () => conns };
}

describe("pgRetention.deleteOlderThan", () => {
  it("test_stops_short_batch / test_rowcount_from_returning: 500,500,12 -> 1012", async () => {
    const s = setup([500, 500, 12]);
    expect(await deleteOlderThan(s.ctx, p, fakeBuild)).toBe(1012);
    expect(s.conns()).toBe(3);
  });

  it("test_batch_own_tx: each batch BEGIN/COMMIT on its own connection", async () => {
    const s = setup([500, 3]);
    await deleteOlderThan(s.ctx, p, fakeBuild);
    expect(s.conns()).toBe(2);
    expect(s.log).toEqual(["BEGIN", DEL, "COMMIT", "BEGIN", DEL, "COMMIT"]);
  });

  it("no BEGIN/COMMIT when manageTransaction is false", async () => {
    const s = setup([2], false);
    expect(await deleteOlderThan(s.ctx, p, fakeBuild)).toBe(2);
    expect(s.log).toEqual([DEL]);
  });

  it("zero rows -> one batch, returns 0", async () => {
    const s = setup([]);
    expect(await deleteOlderThan(s.ctx, p, fakeBuild)).toBe(0);
    expect(s.conns()).toBe(1);
  });

  it("rolls back and rethrows on failure", async () => {
    const log: string[] = [];
    const ctx = makeCtx(
      async <T>(sql: string): Promise<T[]> => {
        log.push(sql);
        if (sql.startsWith("DELETE")) throw new Error("boom");
        return [];
      },
      true,
      () => {},
    );
    await expect(deleteOlderThan(ctx, p, fakeBuild)).rejects.toThrow("boom");
    expect(log).toEqual(["BEGIN", DEL, "ROLLBACK"]);
  });
});

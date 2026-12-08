import { describe, expect, it } from "bun:test";
import type { PgContext } from "../src/adapters/pgContext.js";
import { exportVectors } from "../src/adapters/pgExport.js";
import type { SqlClient } from "../src/interfaces.js";

type Call = { sql: string; params: unknown[] };

function ctxWith(rows: Record<string, unknown>[], calls: Call[] = []): PgContext {
  const client: SqlClient = {
    query: async <T>(sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return rows as T[];
    },
  };
  return {
    txProvider: { withConnection: (fn) => fn(client) },
    manageTransaction: true,
    runTuned: async () => [],
    vectorGucs: () => [],
    iterative: false,
    checkEmbedding: () => {},
  };
}

const base = {
  id: "i1",
  source_type: "faq",
  source_id: "s1",
  chunk_index: "0",
  metadata: '{"k":"v"}',
  created_at: "2026-11-30T10:00:00Z",
  created_at_text: "2026-11-30 10:00:00.123456+00",
};
const p = { tenantId: "t", createdBefore: new Date("2026-12-01T00:00:00Z"), limit: 3 };

describe("pgExport.exportVectors", () => {
  it("maps rows and keeps createdAtText", async () => {
    const [r] = await exportVectors(ctxWith([{ ...base, embedding_text: "[1,0]" }]), p);
    expect(r).toEqual({
      id: "i1",
      sourceType: "faq",
      sourceId: "s1",
      chunkIndex: "0",
      embedding: [1, 0],
      metadata: { k: "v" },
      createdAt: new Date("2026-11-30T10:00:00Z"),
      createdAtText: "2026-11-30 10:00:00.123456+00",
    });
  });

  it("test_embedding_array_or_text", async () => {
    const [a] = await exportVectors(ctxWith([{ ...base, embedding_text: [1, 2] }]), p);
    const [b] = await exportVectors(ctxWith([{ ...base, embedding_text: "[1,2]" }]), p);
    expect(a?.embedding).toEqual([1, 2]);
    expect(b?.embedding).toEqual([1, 2]);
  });

  it("test_metadata_parsed", async () => {
    const [a] = await exportVectors(
      ctxWith([{ ...base, embedding_text: "[1]", metadata: { a: "b" } }]),
      p,
    );
    const [b] = await exportVectors(
      ctxWith([{ ...base, embedding_text: "[1]", metadata: null }]),
      p,
    );
    expect(a?.metadata).toEqual({ a: "b" });
    expect(b?.metadata).toEqual({});
  });

  it("test_limit_passed", async () => {
    const calls: Call[] = [];
    await exportVectors(ctxWith([], calls), { ...p, limit: 7 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.params.at(-1)).toBe(7);
    expect(calls[0]?.params[0]).toBe("t");
  });
});

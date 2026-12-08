import { describe, expect, test } from "bun:test";
import type { PgContext } from "../src/adapters/pgContext";
import { type VectorSqlBuilders, vectorSearch } from "../src/adapters/pgVectorSearch";
import { ReferenceNotFoundError } from "../src/errors";
import type { SqlClient } from "../src/interfaces";
import type { VectorSearchParams } from "../src/types";

interface Calls {
  runTuned: Array<{ gucs: unknown; sql: string; params: unknown[] }>;
  checked: string[];
  built: string[];
}

function setup(rows: Record<string, unknown>[], iterative = false) {
  const calls: Calls = { runTuned: [], checked: [], built: [] };
  const client = {} as SqlClient;
  const gucs = [{ name: "ivfflat.probes", value: "10" }];
  const ctx = {
    txProvider: { withConnection: <T>(fn: (c: SqlClient) => Promise<T>) => fn(client) },
    manageTransaction: true,
    iterative,
    vectorGucs: () => gucs,
    checkEmbedding: (s: string) => {
      calls.checked.push(s);
    },
    runTuned: async (_c: SqlClient, g: unknown, sql: string, params: unknown[]) => {
      calls.runTuned.push({ gucs: g, sql, params });
      return rows;
    },
  } as unknown as PgContext;
  const builders: VectorSqlBuilders = {
    vectorOnly: (_p, it) => {
      calls.built.push(`vec:${it}`);
      return { sql: "VEC", params: ["a"] };
    },
    reference: (_p, it) => {
      calls.built.push(`ref:${it}`);
      return { sql: "REF", params: ["b"] };
    },
  };
  return { ctx, calls, builders, gucs };
}

const base: VectorSearchParams = { tenantId: "t", limit: 5, minScore: 0 };
const ref = {
  sourceType: "faq",
  sourceId: "00000000-0000-4000-8000-000000000001",
  mode: "all" as const,
};

describe("pgVectorSearch.vectorSearch", () => {
  test("test_gucs_via_runTuned", async () => {
    const { ctx, calls, builders, gucs } = setup([], true);
    await vectorSearch(ctx, { ...base, embeddingStr: "[1,0]" }, builders);
    expect(calls.runTuned).toHaveLength(1);
    expect(calls.runTuned[0]?.gucs).toBe(gucs);
    expect(calls.runTuned[0]?.sql).toBe("VEC");
    expect(calls.runTuned[0]?.params).toEqual(["a"]);
    expect(calls.built).toEqual(["vec:true"]);
  });

  test("test_check_embedding_called", async () => {
    const { ctx, calls, builders } = setup([]);
    await vectorSearch(ctx, { ...base, embeddingStr: "[1,0]" }, builders);
    expect(calls.checked).toEqual(["[1,0]"]);
  });

  test("test_both_or_neither_throws", async () => {
    const { ctx, builders } = setup([]);
    await expect(vectorSearch(ctx, base, builders)).rejects.toThrow();
    await expect(
      vectorSearch(ctx, { ...base, embeddingStr: "[1]", reference: ref }, builders),
    ).rejects.toThrow();
  });

  test("test_maps_chunk_index", async () => {
    const { ctx, builders } = setup([
      {
        id: "i1",
        content: "c",
        source_type: "faq",
        source_id: "s",
        chunk_index: "3",
        metadata: "{}",
        score: "0.9",
      },
    ]);
    const out = await vectorSearch(ctx, { ...base, embeddingStr: "[1,0]" }, builders);
    expect(out[0]?.chunkIndex).toBe("3");
    expect(out[0]?.score).toBe(0.9);
    expect(out[0]?.id).toBe("i1");
  });

  test("reference not found throws", async () => {
    const { ctx, builders, calls } = setup([{ ref_count: 0, id: null }]);
    await expect(vectorSearch(ctx, { ...base, reference: ref }, builders)).rejects.toBeInstanceOf(
      ReferenceNotFoundError,
    );
    expect(calls.runTuned[0]?.sql).toBe("REF");
    expect(calls.checked).toEqual([]);
  });

  test("non-UUID reference id is ReferenceNotFoundError without a query", async () => {
    const { ctx, builders, calls } = setup([]);
    await expect(
      vectorSearch(ctx, { ...base, reference: { ...ref, sourceId: "not-a-uuid" } }, builders),
    ).rejects.toBeInstanceOf(ReferenceNotFoundError);
    expect(calls.runTuned).toHaveLength(0);
  });

  test("reference found with no hits returns []", async () => {
    const { ctx, builders } = setup([{ ref_count: 2, id: null }]);
    expect(await vectorSearch(ctx, { ...base, reference: ref }, builders)).toEqual([]);
  });
});

import { describe, expect, it } from "bun:test";
import { CapabilityUnsupportedError } from "../src/errors.js";
import type { RagDatabase } from "../src/interfaces.js";
import { findNearDuplicates } from "../src/nearDuplicates.js";
import type { RankedCandidate, VectorQueryDeps, VectorSearchParams } from "../src/types.js";

function row(sourceId: string | null, chunkIndex: string, score: number): RankedCandidate {
  return {
    id: `${sourceId}-${chunkIndex}`,
    content: `c-${sourceId}-${chunkIndex}`,
    sourceType: "faq",
    sourceId,
    chunkIndex,
    metadata: '{"k":"v"}',
    attributes: "[]",
    score,
  };
}

function makeDeps(rows: RankedCandidate[], withVectorSearch = true) {
  const seen: VectorSearchParams[] = [];
  const db = {
    hybridSearch: async () => ({ vectorRows: [], keywordRows: [], ftsRows: [] }),
    ...(withVectorSearch
      ? {
          vectorSearch: async (p: VectorSearchParams) => {
            seen.push(p);
            return rows;
          },
        }
      : {}),
  } as unknown as RagDatabase;
  const deps: VectorQueryDeps = { tenantId: "t1", db, logger: { info() {}, warn() {} } };
  return { deps, seen };
}

describe("findNearDuplicates", () => {
  it("keeps the best chunk per source, highest score first", async () => {
    // test_best_chunk_per_source
    const { deps } = makeDeps([
      row("a", "0", 0.91),
      row("b", "0", 0.95),
      row("a", "1", 0.97),
      row("b", "1", 0.93),
    ]);
    const out = await findNearDuplicates(
      deps,
      { sourceType: "faq", sourceId: "x" },
      { threshold: 0.9 },
    );
    expect(out.map((r) => [r.sourceId, r.chunkIndex, r.score])).toEqual([
      ["a", "1", 0.97],
      ["b", "0", 0.95],
    ]);
    expect(out[0]).toEqual({
      sourceType: "faq",
      sourceId: "a",
      score: 0.97,
      chunkIndex: "1",
      content: "c-a-1",
      metadata: { k: "v" },
    });
  });

  it("requires a threshold in [0, 1]", async () => {
    // test_threshold_required
    const { deps } = makeDeps([]);
    const ref = { vector: [1, 0] };
    const call = (t: unknown) =>
      findNearDuplicates(deps, ref, { threshold: t } as unknown as { threshold: number });
    await expect(call(undefined)).rejects.toThrow(/threshold/);
    await expect(call(-0.1)).rejects.toThrow(/threshold/);
    await expect(call(1.1)).rejects.toThrow(/threshold/);
    await expect(call(Number.NaN)).rejects.toThrow(/threshold/);
    await expect(call(0)).resolves.toEqual([]);
    await expect(call(1)).resolves.toEqual([]);
  });

  it("does not exclude anything for a raw vector reference", async () => {
    // test_vector_ref_no_exclude
    const { deps, seen } = makeDeps([]);
    await findNearDuplicates(deps, { vector: [1, 0] }, { threshold: 0.9 });
    expect(seen[0]?.embeddingStr).toBe("[1,0]");
    expect(seen[0]?.reference).toBeUndefined();
    expect(seen[0]?.excludeSelf).toBeUndefined();
  });

  it("over-fetches for a source reference and excludes the own source", async () => {
    // test_overfetch
    const { deps, seen } = makeDeps([]);
    await findNearDuplicates(
      deps,
      { sourceType: "faq", sourceId: "x", chunkIndex: "2" },
      { threshold: 0.88, sourceTypes: ["faq"] },
    );
    expect(seen[0]).toMatchObject({
      tenantId: "t1",
      limit: 50,
      minScore: 0.88,
      excludeSelf: "source",
      sourceTypes: ["faq"],
      reference: { sourceType: "faq", sourceId: "x", chunkIndex: "2", mode: "all" },
    });
  });

  it("caps the over-fetch at 1000 and truncates to limit", async () => {
    const { deps, seen } = makeDeps([
      row("a", "0", 0.99),
      row("b", "0", 0.98),
      row("c", "0", 0.97),
    ]);
    const out = await findNearDuplicates(deps, { vector: [1] }, { threshold: 0.5, limit: 2 });
    expect(seen[0]?.limit).toBe(10);
    expect(out.map((r) => r.sourceId)).toEqual(["a", "b"]);
    await findNearDuplicates(deps, { vector: [1] }, { threshold: 0.5, limit: 400 });
    expect(seen[1]?.limit).toBe(1000);
  });

  it("does not merge rows with a null sourceId", async () => {
    const { deps } = makeDeps([row(null, "0", 0.9), row(null, "1", 0.95)]);
    const out = await findNearDuplicates(deps, { vector: [1] }, { threshold: 0.5 });
    expect(out).toHaveLength(2);
  });

  it("rejects a non-positive limit", async () => {
    const { deps } = makeDeps([]);
    await expect(
      findNearDuplicates(deps, { vector: [1] }, { threshold: 0.5, limit: 0 }),
    ).rejects.toThrow(/limit/);
  });

  it("fails closed without db.vectorSearch", async () => {
    const { deps } = makeDeps([], false);
    await expect(
      findNearDuplicates(deps, { vector: [1] }, { threshold: 0.5 }),
    ).rejects.toBeInstanceOf(CapabilityUnsupportedError);
  });
});

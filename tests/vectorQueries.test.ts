import { describe, expect, it } from "bun:test";
import { CapabilityUnsupportedError } from "../src/errors.js";
import type { RagDatabase } from "../src/interfaces.js";
import type { RankedCandidate, VectorQueryDeps, VectorSearchParams } from "../src/types.js";
import { searchByVector, similarTo } from "../src/vectorQueries.js";

const hit: RankedCandidate = {
  id: "1",
  content: "c",
  sourceType: "faq",
  sourceId: "u1",
  chunkIndex: "0",
  metadata: "{}",
  attributes: "[]",
  score: 0.93,
};

function makeDeps(rows: RankedCandidate[] = [hit], withVectorSearch = true) {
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
  const deps: VectorQueryDeps = {
    tenantId: "t1",
    db,
    logger: { info() {}, warn() {} },
  };
  return { deps, seen };
}

describe("searchByVector", () => {
  it("maps rows to RagResult and defaults minScore to 0", async () => {
    const { deps, seen } = makeDeps();
    const out = await searchByVector(deps, [1, 0], { topK: 2 });
    expect(out).toEqual([
      {
        content: "c",
        sourceType: "faq",
        sourceId: "u1",
        chunkIndex: "0",
        score: 0.93,
        metadata: {},
        attributes: [],
      },
    ]);
    expect(seen[0]).toMatchObject({
      tenantId: "t1",
      embeddingStr: "[1,0]",
      limit: 2,
      minScore: 0, // test_min_score_default_zero
    });
    expect(seen[0]?.reference).toBeUndefined();
  });

  it("passes vectorMinScore and scoping through", async () => {
    const { deps, seen } = makeDeps();
    await searchByVector(deps, [1], {
      vectorMinScore: 0.5,
      sourceTypes: ["faq"],
      languages: ["en"],
    });
    expect(seen[0]).toMatchObject({ minScore: 0.5, sourceTypes: ["faq"], languages: ["en"] });
  });

  it("test_bad_vector: rejects empty and non-finite vectors before any DB call", async () => {
    const { deps, seen } = makeDeps();
    for (const bad of [[], [1, Number.NaN], [Number.POSITIVE_INFINITY]]) {
      await expect(searchByVector(deps, bad)).rejects.toThrow(/vector/);
    }
    expect(seen).toHaveLength(0);
  });

  it("test_filter_validated_before_db: invalid filter throws without a DB call", async () => {
    const { deps, seen } = makeDeps();
    await expect(
      searchByVector(deps, [1], { filter: { nonsense: true } as never }),
    ).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it("test_unsupported_db: fails closed with CapabilityUnsupportedError", async () => {
    const { deps } = makeDeps([], false);
    await expect(searchByVector(deps, [1])).rejects.toBeInstanceOf(CapabilityUnsupportedError);
    await expect(similarTo(deps, { sourceType: "faq", sourceId: "u1" })).rejects.toThrow(
      "RagDatabase does not support vectorSearch",
    );
  });
});

describe("similarTo", () => {
  const ref = { sourceType: "faq", sourceId: "u1" };

  it("test_reference_default_all + test_excludeSelf default is source", async () => {
    const { deps, seen } = makeDeps();
    await similarTo(deps, ref);
    expect(seen[0]?.reference).toEqual({ sourceType: "faq", sourceId: "u1", mode: "all" });
    expect(seen[0]?.excludeSelf).toBe("source");
    expect(seen[0]?.embeddingStr).toBeUndefined();
  });

  it("test_excludeSelf_true_is_source", async () => {
    const { deps, seen } = makeDeps();
    await similarTo(deps, ref, { excludeSelf: true });
    expect(seen[0]?.excludeSelf).toBe("source");
  });

  it("test_excludeSelf_false_none", async () => {
    const { deps, seen } = makeDeps();
    await similarTo(deps, ref, { excludeSelf: false });
    expect(seen[0]?.excludeSelf).toBeUndefined();
    expect("excludeSelf" in (seen[0] ?? {})).toBe(false);
  });

  it("passes chunk exclusion, chunkIndex and mode through", async () => {
    const { deps, seen } = makeDeps();
    await similarTo(deps, { ...ref, chunkIndex: "2", reference: "mean" }, { excludeSelf: "chunk" });
    expect(seen[0]?.reference).toEqual({
      sourceType: "faq",
      sourceId: "u1",
      chunkIndex: "2",
      mode: "mean",
    });
    expect(seen[0]?.excludeSelf).toBe("chunk");
  });

  it("validates the filter before the DB call", async () => {
    const { deps, seen } = makeDeps();
    await expect(similarTo(deps, ref, { filter: { bad: 1 } as never })).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it("returns [] when the adapter finds no hits", async () => {
    const { deps } = makeDeps([]);
    expect(await similarTo(deps, ref)).toEqual([]);
  });
});

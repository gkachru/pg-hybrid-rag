import { describe, expect, it } from "bun:test";
import { restoreLegStats } from "../src/rerankPutBack.js";
import type { RagResult } from "../src/types.js";

const mk = (over: Partial<RagResult>): RagResult => ({
  content: "c",
  sourceType: "faq",
  sourceId: "u1",
  chunkIndex: "0",
  score: 1,
  metadata: {},
  attributes: [],
  ...over,
});

describe("restoreLegStats", () => {
  it("copies stats onto the matching reranked result", () => {
    const fused = [mk({ legScores: { vector: 0.9 }, legRanks: { vector: 1 } })];
    const out = restoreLegStats([mk({ score: 0.2 })], fused);
    expect(out[0].legScores).toEqual({ vector: 0.9 });
    expect(out[0].legRanks).toEqual({ vector: 1 });
    expect(out[0].score).toBe(0.2);
  });

  it("test_exact_key: same source, other chunk is not matched", () => {
    const fused = [mk({ chunkIndex: "1", legScores: { vector: 0.9 } })];
    const out = restoreLegStats([mk({ chunkIndex: "0" })], fused);
    expect(out[0].legScores).toBeUndefined();
  });

  it("test_no_chunk_index_untouched", () => {
    const fused = [mk({ chunkIndex: undefined, legScores: { vector: 0.9 } })];
    const r = mk({ chunkIndex: undefined });
    const out = restoreLegStats([r], fused);
    expect(out[0]).toBe(r);
    expect(out[0].legScores).toBeUndefined();
  });

  it("test_ambiguous_key_not_copied", () => {
    const fused = [
      mk({ sourceId: null, legScores: { vector: 0.9 } }),
      mk({ sourceId: null, legScores: { fts: 0.1 } }),
    ];
    const out = restoreLegStats([mk({ sourceId: null })], fused);
    expect(out[0].legScores).toBeUndefined();
  });

  it("test_existing_kept", () => {
    const fused = [mk({ legScores: { vector: 0.9 }, legRanks: { vector: 1 } })];
    const r = mk({ legScores: { fts: 0.5 } });
    const out = restoreLegStats([r], fused);
    expect(out[0].legScores).toEqual({ fts: 0.5 });
    expect(out[0].legRanks).toEqual({ vector: 1 });
  });
});

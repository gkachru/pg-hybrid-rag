import { describe, expect, it, mock } from "bun:test";
import type { RagDatabase, RagLogger, RerankerProvider } from "../src/interfaces.js";
import { RagPipeline } from "../src/RagPipeline.js";
import type { RagResult, RagSearchOptions } from "../src/types.js";

type Row = [content: string, score: number];
const rows = (leg: Row[]) =>
  leg.map(([content, score]) => ({
    id: content,
    content,
    sourceType: "faq",
    sourceId: content,
    chunkIndex: "0",
    metadata: "{}",
    score,
  }));

function setup(
  legs: { vector?: Row[]; keyword?: Row[]; fts?: Row[] },
  scores: Record<string, number> | Error = {},
  searchDefaults?: RagSearchOptions,
) {
  const hybridSearch = mock(async () => ({
    vectorRows: rows(legs.vector ?? []),
    keywordRows: rows(legs.keyword ?? []),
    ftsRows: rows(legs.fts ?? []),
  }));
  const embedQuery = mock(async () => [1]);
  const sent: string[][] = [];
  const reranker: RerankerProvider = {
    rerank: async (_q, results, topN) => {
      sent.push(results.map((r) => r.content));
      if (scores instanceof Error) throw scores;
      return results
        .map(({ legScores: _s, legRanks: _r, ...r }) => ({ ...r, score: scores[r.content] ?? 0.5 }))
        .sort((a, b) => b.score - a.score)
        .slice(0, topN);
    },
  };
  const debug = mock((_obj: Record<string, unknown>, _msg: string) => {});
  const logger = { info: () => {}, warn: () => {}, debug } as unknown as RagLogger;
  const pipeline = new RagPipeline({
    tenantId: "t",
    db: { hybridSearch } as unknown as RagDatabase,
    embedder: { embedQuery, embedDocuments: async () => [] },
    reranker,
    logger,
    searchDefaults,
  });
  const search = (options: RagSearchOptions = {}) =>
    pipeline.search("q", { language: "en", rerank: true, topK: 10, ...options });
  return { search, sent, debug, hybridSearch, embedQuery };
}
const names = (results: RagResult[]) => results.map((r) => r.content);

// A and B are close; C is far; D is far but also a keyword match; E has no cosine at all.
const mixed = {
  vector: [
    ["A", 0.8],
    ["B", 0.76],
    ["D", 0.62],
    ["C", 0.6],
  ] as Row[],
  keyword: [["D", 0.9]] as Row[],
  fts: [["E", 3]] as Row[],
};

describe("rerankVectorGap", () => {
  it("reranks only candidates within the gap and appends the rest in fused order", async () => {
    const fused = names(await setup(mixed).search({ rerank: false }));
    const { search, sent } = setup(mixed, { A: 0.2, B: 0.9 });
    const out = await search({ rerankVectorGap: 0.075 });
    expect(sent.map((s) => [...s].sort())).toEqual([["A", "B"]]);
    expect(names(out)).toEqual(["B", "A", ...fused.filter((n) => n !== "A" && n !== "B")]);
    expect(out[0].score).toBe(0.9);
    expect(out[0].legScores).toEqual({ vector: 0.76 });
    // Unscored results keep their fused score.
    expect(out.find((r) => r.content === "E")?.score).toBeLessThan(0.05);
  });

  it("uses the configured gap", async () => {
    const { search, sent } = setup(mixed);
    await search({ rerankVectorGap: 0.19 });
    expect(sent[0].sort()).toEqual(["A", "B", "D"]);
  });

  it("reranks every candidate when the gap is unset", async () => {
    const { search, sent } = setup(mixed);
    await search();
    expect(sent[0].sort()).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("skips the reranker when one candidate is clearly ahead, and puts it first", async () => {
    const { search, sent, debug } = setup(mixed);
    const out = await search({ rerankVectorGap: 0.01 });
    expect(sent).toEqual([]);
    expect(out[0].content).toBe("A");
    expect(out).toHaveLength(5);
    const done = debug.mock.calls.find(([, msg]) => msg === "Search completed");
    expect(done?.[0]).toMatchObject({ rerankerApplied: false, rerankInputCount: 0 });
  });

  it("skips the reranker for a lone vector result, but not without a gap", async () => {
    const { search, sent } = setup({ vector: [["A", 0.8]] });
    expect(names(await search({ rerankVectorGap: 0.075 }))).toEqual(["A"]);
    expect(sent).toEqual([]);
    await search();
    expect(sent).toEqual([["A"]]);
  });

  it("caps the list at topK when the reranker is skipped", async () => {
    const { search, sent } = setup(mixed);
    const out = await search({ rerankVectorGap: 0.01, topK: 2, rerankCandidates: 10 });
    expect(sent).toEqual([]);
    expect(out).toHaveLength(2);
    expect(out[0].content).toBe("A");
  });

  it("accepts 0: only candidates tied with the best are close", async () => {
    const vector: Row[] = [
      ["A", 0.8],
      ["B", 0.8],
      ["C", 0.79],
    ];
    const { search, sent, debug } = setup({ vector });
    await search({ rerankVectorGap: 0 });
    expect(sent).toEqual([["A", "B"]]);
    const done = debug.mock.calls.find(([, msg]) => msg === "Search completed");
    expect(done?.[0]).toMatchObject({ rerankerApplied: true, rerankInputCount: 2 });
  });

  it("lets a call turn a saved gap off with null", async () => {
    const { search, sent } = setup(mixed, {}, { rerankVectorGap: 0.075 });
    await search();
    await search({ rerankVectorGap: null });
    expect(sent.map((s) => s.length)).toEqual([2, 5]);
  });

  it("returns nothing when the reranker keeps none of the close candidates", async () => {
    const { search } = setup(mixed, { A: Number.NaN, B: Number.NaN });
    expect(await search({ rerankVectorGap: 0.075 })).toEqual([]);
  });

  it("reranks everything when no candidate has a vector score", async () => {
    const { search, sent } = setup({ keyword: mixed.keyword, fts: mixed.fts });
    await search({ rerankVectorGap: 0.075 });
    expect(sent[0].sort()).toEqual(["D", "E"]);
    const lone = setup({ fts: mixed.fts });
    await lone.search({ rerankVectorGap: 0.075 });
    expect(lone.sent).toEqual([["E"]]);
  });

  it("drops unscored candidates and never skips when an absolute floor is set", async () => {
    const { search, sent } = setup(mixed, { A: 0.05, B: 0.9 });
    const options = { rerankerMinAbsoluteScore: 0.1 };
    expect(names(await search({ ...options, rerankVectorGap: 0.075 }))).toEqual(["B"]);
    expect(await search({ ...options, rerankVectorGap: 0.01 })).toEqual([]);
    expect(sent).toHaveLength(2);
  });

  it("does not let an unscored candidate pass a reranker match threshold", async () => {
    const { search, sent } = setup(mixed, { A: 0.05 });
    const options = {
      fallbackLanguages: ["en"],
      vectorMinScore: 0.4,
      minMatch: { vector: 0.5, reranker: 0.3 },
      rerankVectorGap: 0.01,
    };
    expect(await search(options)).toEqual([]);
    expect(sent).toEqual([["A"]]);
  });

  it("caps the combined list at topK", async () => {
    const { search } = setup(mixed, { A: 0.2, B: 0.9 });
    const out = await search({ rerankVectorGap: 0.075, topK: 3, rerankCandidates: 10 });
    expect(names(out).slice(0, 2)).toEqual(["B", "A"]);
    expect(out).toHaveLength(3);
  });

  it("falls back to the fused order when the reranker fails", async () => {
    const fused = names(await setup(mixed).search({ rerank: false }));
    const { search } = setup(mixed, new Error("down"));
    expect(names(await search({ rerankVectorGap: 0.075 }))).toEqual(fused);
  });

  it("rejects an invalid gap before any embedding or database work", async () => {
    for (const gap of [-0.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { search, embedQuery, hybridSearch } = setup(mixed);
      await expect(search({ rerankVectorGap: gap })).rejects.toThrow("rerankVectorGap");
      expect(embedQuery).not.toHaveBeenCalled();
      expect(hybridSearch).not.toHaveBeenCalled();
    }
  });
});

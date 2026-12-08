import { describe, expect, it } from "bun:test";
import { applyLinearFusion } from "../src/linearFusion.js";

const c = (id: string, score?: number) => ({
  id,
  content: id,
  sourceType: "faq",
  sourceId: id,
  metadata: "{}",
  ...(score === undefined ? {} : { score }),
});

describe("applyLinearFusion", () => {
  it("minmax: orders by normalized score within a single leg", () => {
    // raw [0.95, 0.80, 0.55] -> minmax [1.0, 0.625, 0.0]
    const out = applyLinearFusion([{ items: [c("hi", 0.95), c("mid", 0.8), c("lo", 0.55)] }], 10);
    expect(out.map((r) => r.content)).toEqual(["hi", "mid", "lo"]);
    expect(out[0].score).toBeCloseTo(1.0, 6);
    expect(out[1].score).toBeCloseTo(0.625, 6);
    expect(out[2].score).toBeCloseTo(0.0, 6);
  });

  it("l2: normalizes by vector norm, preserving relative magnitude", () => {
    // raw [0.95, 0.80, 0.55], norm = sqrt(0.95^2+0.8^2+0.55^2) ~= 1.3454
    const out = applyLinearFusion(
      [{ items: [c("a", 0.95), c("b", 0.8), c("c", 0.55)] }],
      10,
      undefined,
      "l2",
    );
    const norm = Math.sqrt(0.95 ** 2 + 0.8 ** 2 + 0.55 ** 2);
    expect(out[0].score).toBeCloseTo(0.95 / norm, 6);
    expect(out[2].score).toBeCloseTo(0.55 / norm, 6);
  });

  it("l2: a single positive-score leg normalizes to 1.0", () => {
    const out = applyLinearFusion([{ items: [c("only", 0.42)] }], 10, undefined, "l2");
    expect(out[0].score).toBeCloseTo(1.0, 6);
  });

  it("weighted sum across legs dedups by id", () => {
    // vector: A=1.0,B=0.0 (minmax of [0.9,0.5]); keyword: A=1.0 (single -> 1.0)
    // weights [1,2]: A = 1*1.0 + 2*1.0 = 3.0; B = 1*0.0 = 0.0
    const out = applyLinearFusion(
      [{ items: [c("A", 0.9), c("B", 0.5)] }, { items: [c("A", 0.3)] }],
      10,
      [1, 2],
    );
    expect(out[0].content).toBe("A");
    expect(out[0].score).toBeCloseTo(3.0, 6);
    const b = out.find((r) => r.content === "B");
    expect(b?.score).toBeCloseTo(0.0, 6);
  });

  it("minmax: a single-candidate or all-equal leg normalizes to 1.0", () => {
    const single = applyLinearFusion([{ items: [c("only", 0.42)] }], 10);
    expect(single[0].score).toBeCloseTo(1.0, 6);
    const equal = applyLinearFusion([{ items: [c("x", 0.5), c("y", 0.5)] }], 10);
    expect(equal[0].score).toBeCloseTo(1.0, 6);
    expect(equal[1].score).toBeCloseTo(1.0, 6);
  });

  it("treats an absent or non-finite score as 0", () => {
    // both scores absent -> [0,0] -> minmax max==min -> both 1.0 (degenerate rule)
    const out = applyLinearFusion([{ items: [c("p"), c("q")] }], 10);
    expect(out.every((r) => Number.isFinite(r.score))).toBe(true);
    expect(out[0].score).toBeCloseTo(1.0, 6);
    expect(out[1].score).toBeCloseTo(1.0, 6);
  });

  it("skips an empty leg and respects topK", () => {
    const out = applyLinearFusion(
      [{ items: [c("A", 0.9), c("B", 0.5), c("C", 0.1)] }, { items: [] }],
      2,
    );
    expect(out).toHaveLength(2);
    expect(out.map((r) => r.content)).toEqual(["A", "B"]);
  });

  it("minmax: a lone doc in a single-item leg gets full 1.0 endorsement (documented sharp edge)", () => {
    // vector leg: strong (0.9) -> minmax 1.0, weak (0.1) -> minmax 0.0
    // keyword leg: a DIFFERENT, lone doc -> minmax max===min -> 1.0
    // equal weights: irrelevant ties strong at 1.0, both above weak (0.0)
    const out = applyLinearFusion(
      [{ items: [c("strong", 0.9), c("weak", 0.1)] }, { items: [c("irrelevant", 0.3)] }],
      10,
    );
    const irrelevant = out.find((r) => r.content === "irrelevant");
    const weak = out.find((r) => r.content === "weak");
    expect(irrelevant?.score).toBeCloseTo(1.0, 6); // full leg endorsement despite being a lone weak hit
    expect(weak?.score).toBeCloseTo(0.0, 6);
    expect(irrelevant?.score ?? 0).toBeGreaterThan(weak?.score ?? 1); // lone hit outranks the weak vector hit
  });

  it("parses metadata via the shared mapper", () => {
    const out = applyLinearFusion(
      [
        {
          items: [
            {
              id: "m",
              content: "M",
              sourceType: "faq",
              sourceId: "1",
              metadata: '{"k":"v"}',
              score: 1,
            },
          ],
        },
      ],
      10,
    );
    expect(out[0].metadata).toEqual({ k: "v" });
  });
});

describe("applyLinearFusion leg stats", () => {
  const mk = (id: string, score?: number) => ({
    id,
    content: id,
    sourceType: "faq",
    sourceId: id,
    metadata: "{}",
    ...(score === undefined ? {} : { score }),
  });

  it("test_raw_not_normalized: legScores are raw SQL scores, fused score is normalized", () => {
    const out = applyLinearFusion(
      [{ items: [mk("a", 0.9), mk("b", 0.5)] }, { items: [mk("a", 40)] }],
      10,
    );
    const a = out.find((r) => r.content === "a");
    expect(a?.legScores).toEqual({ vector: 0.9, keyword: 40 });
    expect(a?.legRanks).toEqual({ vector: 1, keyword: 1 });
    expect(a?.score).toBeCloseTo(2, 9); // 1 (minmax top) + 1 (lone hit)
  });

  it("test_missing_score: rank without score", () => {
    const out = applyLinearFusion([{ items: [mk("a")] }], 5);
    expect(out[0].legRanks).toEqual({ vector: 1 });
    expect(out[0].legScores).toEqual({});
  });

  it("test_named_legs: name overrides position", () => {
    const out = applyLinearFusion([{ name: "fts", items: [mk("a", 2)] }], 5);
    expect(out[0].legRanks).toEqual({ fts: 1 });
    expect(out[0].legScores).toEqual({ fts: 2 });
  });

  it("test_fused_unchanged: fused score and order match the unnamed call", () => {
    const legs = [{ items: [mk("a", 0.9), mk("b", 0.5)] }, { items: [mk("b", 3), mk("c", 1)] }];
    const out = applyLinearFusion(legs, 10, [2, 1]);
    expect(out.map((r) => [r.content, r.score])).toEqual([
      ["a", 2],
      ["b", 1],
      ["c", 0],
    ]);
    const named = applyLinearFusion(
      [
        { name: "vector", items: legs[0].items },
        { name: "keyword", items: legs[1].items },
      ],
      10,
      [2, 1],
    );
    expect(named.map((r) => [r.content, r.score])).toEqual(out.map((r) => [r.content, r.score]));
  });
});

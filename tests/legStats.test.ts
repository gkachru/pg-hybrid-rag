import { describe, expect, it } from "bun:test";
import { type LegStats, legStatsFor, recordLegStat, resolveLegName } from "../src/legStats.js";
import type { RankedCandidate } from "../src/types.js";

const c = (id: string, score?: number): RankedCandidate => ({
  id,
  content: id,
  sourceType: "faq",
  sourceId: id,
  metadata: "{}",
  ...(score === undefined ? {} : { score }),
});

describe("legStats", () => {
  it("resolveLegName: position default, explicit name overrides, none past index 2", () => {
    expect(resolveLegName({}, 0)).toBe("vector");
    expect(resolveLegName({}, 1)).toBe("keyword");
    expect(resolveLegName({}, 2)).toBe("fts");
    expect(resolveLegName({}, 3)).toBeUndefined();
    expect(resolveLegName({ name: "fts" }, 0)).toBe("fts");
  });

  it("records 1-based rank and raw score; first appearance in a leg wins", () => {
    const m = new Map<string, LegStats>();
    recordLegStat(m, c("a", 0.9), "vector", 0);
    recordLegStat(m, c("a", 0.1), "vector", 4);
    expect(m.get("a")).toEqual({ legScores: { vector: 0.9 }, legRanks: { vector: 1 } });
  });

  it("test_missing_score: rank without score; non-finite score is ignored", () => {
    const m = new Map<string, LegStats>();
    recordLegStat(m, c("a"), "keyword", 2);
    recordLegStat(m, c("b", Number.NaN), "fts", 0);
    expect(m.get("a")).toEqual({ legScores: {}, legRanks: { keyword: 3 } });
    expect(m.get("b")).toEqual({ legScores: {}, legRanks: { fts: 1 } });
  });

  it("unnamed leg records nothing; legStatsFor defaults to empty", () => {
    const m = new Map<string, LegStats>();
    recordLegStat(m, c("a", 1), undefined, 0);
    expect(m.size).toBe(0);
    expect(legStatsFor(m, "a")).toEqual({ legScores: {}, legRanks: {} });
  });
});

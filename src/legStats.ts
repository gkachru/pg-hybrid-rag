import type { LegName, RankedCandidate } from "./types.js";

/** Leg order used by the pipeline: [vector, keyword, fts]. A leg without a `name` takes its position's name. */
const POSITIONAL_LEG_NAMES: readonly LegName[] = ["vector", "keyword", "fts"];

/** Per-row, per-leg statistics collected while fusing. */
export interface LegStats {
  /** Raw (un-normalized) leg scores, present only for legs that reported a finite score. */
  legScores: Partial<Record<LegName, number>>;
  /** 1-based rank within each leg that matched the row. */
  legRanks: Partial<Record<LegName, number>>;
}

/** Name of the leg at `index`: an explicit `name` wins over position; unnamed legs past the third have none. */
export function resolveLegName(leg: { name?: LegName }, index: number): LegName | undefined {
  return leg.name ?? POSITIONAL_LEG_NAMES[index];
}

/**
 * Record `item`'s appearance in a leg at 0-based `position`. The first (best) appearance of an id in
 * a leg wins. A missing or non-finite score leaves the leg out of `legScores` but keeps its rank.
 */
export function recordLegStat(
  stats: Map<string, LegStats>,
  item: RankedCandidate,
  name: LegName | undefined,
  position: number,
): void {
  if (!name) return;
  let entry = stats.get(item.id);
  if (!entry) {
    entry = { legScores: {}, legRanks: {} };
    stats.set(item.id, entry);
  }
  if (entry.legRanks[name] !== undefined) return;
  entry.legRanks[name] = position + 1;
  if (typeof item.score === "number" && Number.isFinite(item.score)) {
    entry.legScores[name] = item.score;
  }
}

/** The stats for `id`, or empty maps when the row matched no named leg. */
export function legStatsFor(stats: Map<string, LegStats>, id: string): LegStats {
  return stats.get(id) ?? { legScores: {}, legRanks: {} };
}

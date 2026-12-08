import type { RagResult } from "./types.js";

const keyOf = (r: RagResult): string | undefined =>
  r.chunkIndex === undefined
    ? undefined
    : `${r.sourceType}\u0000${r.sourceId}\u0000${r.chunkIndex}`;

/**
 * Rerankers return fresh objects that drop per-leg stats. Copies `legScores`/`legRanks`
 * from the fused candidate with the same (sourceType, sourceId, chunkIndex) onto each
 * reranked result. Results without a chunkIndex, or that already carry the field, are
 * left as-is.
 */
export function restoreLegStats(reranked: RagResult[], fused: RagResult[]): RagResult[] {
  // A key shared by several fused rows (e.g. null-sourceId rows with the same chunkIndex) cannot
  // identify one candidate: leave those unmatched rather than copy another row's stats.
  const byKey = new Map<string, RagResult | null>();
  for (const f of fused) {
    const k = keyOf(f);
    if (k === undefined) continue;
    byKey.set(k, byKey.has(k) ? null : f);
  }
  return reranked.map((r) => {
    const k = keyOf(r);
    const src = k === undefined ? undefined : (byKey.get(k) ?? undefined);
    if (!src) return r;
    const legScores = r.legScores ?? src.legScores;
    const legRanks = r.legRanks ?? src.legRanks;
    if (legScores === r.legScores && legRanks === r.legRanks) return r;
    return {
      ...r,
      ...(legScores ? { legScores } : {}),
      ...(legRanks ? { legRanks } : {}),
    };
  });
}

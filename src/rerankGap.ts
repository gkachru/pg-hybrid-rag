import type { RagResult } from "./types.js";

/** Throws unless `gap` is unset, null or a finite number of at least 0. */
export function assertRerankVectorGap(gap: number | null | undefined): void {
  if (gap != null && !(Number.isFinite(gap) && gap >= 0)) {
    throw new Error(`rerankVectorGap must be a finite number of at least 0 (got ${String(gap)})`);
  }
}

/**
 * Splits fused candidates by vector score: `close` holds those within `gap` of the best one, `rest`
 * the others, including candidates the vector leg did not return. Both keep the fused order.
 * Without a gap, or when no candidate has a vector score to measure from, all are close.
 */
export function splitByVectorGap(
  candidates: RagResult[],
  gap: number | null | undefined,
): { close: RagResult[]; rest: RagResult[] } {
  const best = candidates.reduce(
    (max, r) => Math.max(max, r.legScores?.vector ?? Number.NEGATIVE_INFINITY),
    Number.NEGATIVE_INFINITY,
  );
  if (gap == null || best === Number.NEGATIVE_INFINITY) {
    return { close: candidates, rest: [] };
  }
  const close: RagResult[] = [];
  const rest: RagResult[] = [];
  for (const r of candidates) {
    const score = r.legScores?.vector;
    (score !== undefined && score >= best - gap ? close : rest).push(r);
  }
  return { close, rest };
}

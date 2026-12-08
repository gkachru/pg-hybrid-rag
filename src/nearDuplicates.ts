import type {
  NearDuplicate,
  NearDuplicateOptions,
  VectorQueryDeps,
  VectorReference,
} from "./types.js";
import { requireVectorSearch, searchByVector, similarTo } from "./vectorQueries.js";

const DEFAULT_LIMIT = 10;
const OVERFETCH_FACTOR = 5;
const MAX_FETCH = 1000;

/**
 * Sources whose best chunk scores at or above `options.threshold` against the reference,
 * one entry per source (its best chunk), highest score first. A source reference never
 * returns its own source; a raw vector has nothing to exclude.
 *
 * It fetches at most `min(5 × limit, 1000)` chunks before collapsing them per source, so when
 * many chunks of the same sources match it can return fewer than `limit` entries.
 */
export async function findNearDuplicates(
  deps: VectorQueryDeps,
  ref: VectorReference,
  options: NearDuplicateOptions,
): Promise<NearDuplicate[]> {
  requireVectorSearch(deps);
  const threshold = options?.threshold;
  if (
    typeof threshold !== "number" ||
    !Number.isFinite(threshold) ||
    threshold < 0 ||
    threshold > 1
  ) {
    throw new Error(
      `threshold is required and must be a number between 0 and 1 (got ${threshold})`,
    );
  }
  const limit = options.limit ?? DEFAULT_LIMIT;
  if (!(Number.isInteger(limit) && limit > 0)) {
    throw new Error(`limit must be a positive integer (got ${limit})`);
  }

  // Several chunks of one source can match; over-fetch so collapsing them still fills `limit`.
  const shared = {
    topK: Math.min(limit * OVERFETCH_FACTOR, MAX_FETCH),
    vectorMinScore: threshold,
    sourceTypes: options.sourceTypes,
    filter: options.filter,
  };
  const results =
    "vector" in ref
      ? await searchByVector(deps, ref.vector, shared)
      : await similarTo(deps, { ...ref, reference: "all" }, { ...shared, excludeSelf: "source" });

  const best = new Map<string, NearDuplicate>();
  results.forEach((r, i) => {
    // A null sourceId cannot be grouped; keep each such row on its own.
    const key = r.sourceId === null ? `\0row${i}` : `${r.sourceType}\0${r.sourceId}`;
    const prev = best.get(key);
    if (prev && prev.score >= r.score) return;
    best.set(key, {
      sourceType: r.sourceType,
      sourceId: r.sourceId,
      score: r.score,
      ...(r.chunkIndex !== undefined ? { chunkIndex: r.chunkIndex } : {}),
      content: r.content,
      metadata: r.metadata,
    });
  });
  return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

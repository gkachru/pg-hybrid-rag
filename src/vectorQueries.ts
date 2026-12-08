import { CapabilityUnsupportedError } from "./errors.js";
import { toRagResult } from "./fusionShared.js";
import { assertValidFilter } from "./metadata/filterSchema.js";
import type {
  RagResult,
  SimilarToOptions,
  SourceReference,
  VectorQueryDeps,
  VectorSearchOptions,
  VectorSearchParams,
} from "./types.js";

const DEFAULT_TOP_K = 5;

function requireVectorSearch(deps: VectorQueryDeps) {
  const search = deps.db.vectorSearch?.bind(deps.db);
  if (!search) throw new CapabilityUnsupportedError("vectorSearch");
  return search;
}

function assertValidVector(vector: number[]): void {
  if (!Array.isArray(vector) || vector.length === 0) {
    throw new Error("vector must be a non-empty array of numbers");
  }
  for (const x of vector) {
    if (typeof x !== "number" || !Number.isFinite(x)) {
      throw new Error("vector must contain only finite numbers");
    }
  }
}

/** Validates the shared options and returns the common VectorSearchParams fields. */
function commonParams(
  deps: VectorQueryDeps,
  options: VectorSearchOptions | undefined,
): Pick<
  VectorSearchParams,
  "tenantId" | "limit" | "minScore" | "sourceTypes" | "sourceIds" | "languages" | "attributeFilter"
> {
  const topK = options?.topK ?? DEFAULT_TOP_K;
  if (!(Number.isInteger(topK) && topK > 0)) {
    throw new Error(`topK must be a positive integer (got ${topK})`);
  }
  const attributeFilter =
    options?.filter !== undefined
      ? assertValidFilter(options.filter, { limits: deps.filterLimits })
      : undefined;
  return {
    tenantId: deps.tenantId,
    limit: topK,
    minScore: options?.vectorMinScore ?? 0,
    sourceTypes: options?.sourceTypes,
    sourceIds: options?.sourceIds,
    languages: options?.languages,
    attributeFilter,
  };
}

function toResults(rows: Awaited<ReturnType<NonNullable<VectorQueryDeps["db"]["vectorSearch"]>>>) {
  return rows.map((c): RagResult => {
    const r = toRagResult(c, c.score ?? 0);
    return c.chunkIndex !== undefined ? { ...r, chunkIndex: c.chunkIndex } : r;
  });
}

/** Vector-only search by a caller-supplied embedding. Score = cosine similarity. */
export async function searchByVector(
  deps: VectorQueryDeps,
  vector: number[],
  options?: VectorSearchOptions,
): Promise<RagResult[]> {
  const search = requireVectorSearch(deps);
  assertValidVector(vector);
  const common = commonParams(deps, options);
  const rows = await search({ ...common, embeddingStr: `[${vector.join(",")}]` });
  return toResults(rows);
}

/** Nearest neighbours of a stored source/chunk. Excludes the reference's own source by default. */
export async function similarTo(
  deps: VectorQueryDeps,
  ref: SourceReference,
  options?: SimilarToOptions,
): Promise<RagResult[]> {
  const search = requireVectorSearch(deps);
  const common = commonParams(deps, options);
  const ex = options?.excludeSelf;
  const excludeSelf = ex === undefined || ex === true ? "source" : ex === false ? undefined : ex;
  const rows = await search({
    ...common,
    reference: {
      sourceType: ref.sourceType,
      sourceId: ref.sourceId,
      ...(ref.chunkIndex !== undefined ? { chunkIndex: ref.chunkIndex } : {}),
      mode: ref.reference ?? "all",
    },
    ...(excludeSelf ? { excludeSelf } : {}),
  });
  return toResults(rows);
}

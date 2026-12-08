import { AttributeFiltersUnsupportedError, CapabilityUnsupportedError } from "./errors.js";
import { toRagResult } from "./fusionShared.js";
import { assertValidFilter } from "./metadata/filterSchema.js";
import type {
  RagResult,
  RankedCandidate,
  SimilarToOptions,
  SourceReference,
  VectorQueryDeps,
  VectorSearchOptions,
  VectorSearchParams,
} from "./types.js";

const DEFAULT_TOP_K = 5;
/** Upper bound on topK for the vector-only paths (reference mode "all" runs one scan per chunk). */
export const MAX_VECTOR_TOP_K = 1000;

/** Returns the bound `vectorSearch`, or throws CapabilityUnsupportedError when the adapter lacks it. */
export function requireVectorSearch(deps: VectorQueryDeps) {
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
  if (!(Number.isInteger(topK) && topK > 0 && topK <= MAX_VECTOR_TOP_K)) {
    throw new Error(`topK must be an integer between 1 and ${MAX_VECTOR_TOP_K} (got ${topK})`);
  }
  const minScore = options?.vectorMinScore ?? 0;
  if (typeof minScore !== "number" || !Number.isFinite(minScore) || minScore < -1 || minScore > 1) {
    throw new Error(`vectorMinScore must be a number between -1 and 1 (got ${minScore})`);
  }
  let attributeFilter: VectorSearchParams["attributeFilter"];
  if (options?.filter !== undefined) {
    // Fail closed: an adapter that does not declare vector-path filter support may ignore it.
    if (deps.db.supportsVectorAttributeFilters !== true) {
      throw new AttributeFiltersUnsupportedError(
        "Attribute filters are not supported by the configured database's vectorSearch " +
          "(set supportsVectorAttributeFilters = true once it applies VectorSearchParams.attributeFilter)",
      );
    }
    attributeFilter = assertValidFilter(options.filter, { limits: deps.filterLimits });
  }
  return {
    tenantId: deps.tenantId,
    limit: topK,
    minScore,
    sourceTypes: options?.sourceTypes,
    sourceIds: options?.sourceIds,
    languages: options?.languages,
    attributeFilter,
  };
}

function toResults(rows: RankedCandidate[]): RagResult[] {
  // toRagResult carries chunkIndex through when the candidate has one.
  return rows.map((c) => toRagResult(c, c.score ?? 0));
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

function resolveExcludeSelf(ex: SimilarToOptions["excludeSelf"]): "source" | "chunk" | undefined {
  if (ex === undefined || ex === true || ex === "source") return "source";
  if (ex === false) return undefined;
  if (ex === "chunk") return "chunk";
  throw new Error(`excludeSelf must be true, false, "source" or "chunk" (got ${String(ex)})`);
}

/** Nearest neighbours of a stored source/chunk. Excludes the reference's own source by default. */
export async function similarTo(
  deps: VectorQueryDeps,
  ref: SourceReference,
  options?: SimilarToOptions,
): Promise<RagResult[]> {
  const search = requireVectorSearch(deps);
  const common = commonParams(deps, options);
  const excludeSelf = resolveExcludeSelf(options?.excludeSelf);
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

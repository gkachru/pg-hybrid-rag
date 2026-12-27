import { describe, expect, it } from "bun:test";
import * as api from "../src/index.js";

/** Runtime exports of 0.7.5. */
const KEPT = [
  "AttributeFiltersUnsupportedError",
  "AttributeValidationError",
  "Bm25Fts",
  "CachingMetadataCatalog",
  "CachingStopWordsLoader",
  "CachingSynonymLoader",
  "CapabilityUnsupportedError",
  "Chunker",
  "DEFAULT_ATTRIBUTE_LIMITS",
  "DEFAULT_FILTER_LIMITS",
  "EldLanguageDetector",
  "EmbeddingApiError",
  "EmbeddingResponseError",
  "FILTER_GENERATION_SCHEMA",
  "FILTER_JSON_SCHEMA",
  "FilterModelApiError",
  "FilterModelResponseError",
  "FilterValidationError",
  "GLOBAL_NS",
  "IntlSegmenterAdapter",
  "InvalidCursorError",
  "LanguageNormalizer",
  "OpenAiCompatibleEmbedder",
  "OpenAiCompatibleFilterModel",
  "OpenAiCompatibleTranslator",
  "PostgresRagDatabase",
  "RagExporter",
  "RagIndexer",
  "RagPipeline",
  "ReferenceNotFoundError",
  "RetentionIncompleteError",
  "TRAILING_PUNCTUATION",
  "TranslatorApiError",
  "TranslatorResponseError",
  "TsvectorFts",
  "applyLinearFusion",
  "applyRRF",
  "assertValidFilter",
  "buildBm25Query",
  "buildFilters",
  "buildFtsQuery",
  "detectLanguage",
  "expandQueryWithSynonyms",
  "normalizeAttributes",
  "normalizeForLanguage",
  "parseAttributes",
  "ragMigrate",
  "recommendForLanguage",
  "removeStopWords",
  "serializeAttributes",
  "stripTrailingPunctuation",
  "toRankedCandidate",
  "validateFilter",
];

const ADDED = [
  "StoreError",
  "ConfigValidationError",
  "UnknownProviderError",
  "ConfigNotFoundError",
  "StoreManager",
  "PipelineConfigStore",
  "PipelineFactory",
  "ProviderRegistry",
  "createDefaultRegistry",
  "eldDefinition",
  "CohereCompatibleReranker",
  "TeiReranker",
  "LlamaCppReranker",
  "RerankerApiError",
  "RerankerResponseError",
];

const INTERNAL = [
  "parseOptions",
  "storeTable",
  "buildCreateDdl",
  "syncStores",
  "readStore",
  "readFeatures",
  "buildProviders",
  "registerBuiltIns",
  "mergeSearchOptions",
  "assertIdentifier",
];

describe("public API", () => {
  it("test_075_exports_kept", () => {
    for (const name of KEPT) expect(api).toHaveProperty(name);
  });

  it("exports the config, store and reranker API", () => {
    for (const name of ADDED) expect(api).toHaveProperty(name);
  });

  it("keeps helpers internal", () => {
    for (const name of INTERNAL) expect(api).not.toHaveProperty(name);
  });
});

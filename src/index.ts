// Adapters

export type { CachingMetadataCatalogConfig } from "./adapters/CachingMetadataCatalog.js";
export { CachingMetadataCatalog } from "./adapters/CachingMetadataCatalog.js";
export type { CachingStopWordsLoaderConfig } from "./adapters/CachingStopWordsLoader.js";
export { CachingStopWordsLoader } from "./adapters/CachingStopWordsLoader.js";
export type { CachingSynonymLoaderConfig } from "./adapters/CachingSynonymLoader.js";
export { CachingSynonymLoader } from "./adapters/CachingSynonymLoader.js";
export type { CohereCompatibleRerankerConfig } from "./adapters/CohereCompatibleReranker.js";
export { CohereCompatibleReranker } from "./adapters/CohereCompatibleReranker.js";
export type { EldLanguageDetectorConfig, EldLike } from "./adapters/EldLanguageDetector.js";
export { EldLanguageDetector } from "./adapters/EldLanguageDetector.js";
export { Bm25Fts } from "./adapters/fts/Bm25Fts.js";
export { TsvectorFts } from "./adapters/fts/TsvectorFts.js";
export type { IntlSegmenterAdapterConfig } from "./adapters/IntlSegmenter.js";
export { IntlSegmenterAdapter } from "./adapters/IntlSegmenter.js";
export type { LlamaCppRerankerConfig } from "./adapters/LlamaCppReranker.js";
export { LlamaCppReranker } from "./adapters/LlamaCppReranker.js";
export type { OpenAiCompatibleEmbedderConfig } from "./adapters/OpenAiCompatibleEmbedder.js";
export {
  EmbeddingApiError,
  EmbeddingResponseError,
  OpenAiCompatibleEmbedder,
} from "./adapters/OpenAiCompatibleEmbedder.js";
export type { OpenAiCompatibleFilterModelConfig } from "./adapters/OpenAiCompatibleFilterModel.js";
export {
  FilterModelApiError,
  FilterModelResponseError,
  OpenAiCompatibleFilterModel,
} from "./adapters/OpenAiCompatibleFilterModel.js";
export type { OpenAiCompatibleTranslatorConfig } from "./adapters/OpenAiCompatibleTranslator.js";
export {
  OpenAiCompatibleTranslator,
  TranslatorApiError,
  TranslatorResponseError,
} from "./adapters/OpenAiCompatibleTranslator.js";
export type { PostgresRagDatabaseOptions } from "./adapters/PostgresRagDatabase.js";
export { PostgresRagDatabase } from "./adapters/PostgresRagDatabase.js";
export { RerankerApiError, RerankerResponseError } from "./adapters/rerankHttp.js";
export type { BuiltFilters, SearchFilters } from "./adapters/sqlHelpers.js";
export { buildFilters, toRankedCandidate } from "./adapters/sqlHelpers.js";
export type { TeiRerankerConfig } from "./adapters/TeiReranker.js";
export { TeiReranker } from "./adapters/TeiReranker.js";
export type { StoreTable } from "./adapters/tableName.js";
export { Chunker, type ChunkerConfig } from "./Chunker.js";
// Saved pipeline configs and stores
export { eldDefinition } from "./config/definitions.js";
export type { PipelineConfigStoreOptions } from "./config/PipelineConfigStore.js";
export { PipelineConfigStore } from "./config/PipelineConfigStore.js";
export type { LoadedPipeline, PipelineFactoryConfig } from "./config/PipelineFactory.js";
export { PipelineFactory } from "./config/PipelineFactory.js";
export { createDefaultRegistry, ProviderRegistry } from "./config/registry.js";
export type {
  Connection,
  ConnectionSource,
  PipelineConfig,
  PipelineConfigVersion,
  ProviderContext,
  ProviderDefinition,
  ProviderKind,
  ProviderMap,
  ProviderRef,
  SearchDefaults,
  StoreFeatures,
  StoreProviders,
  StoreRecord,
} from "./config/types.js";
// Core
export {
  AttributeFiltersUnsupportedError,
  CapabilityUnsupportedError,
  ConfigNotFoundError,
  ConfigValidationError,
  InvalidCursorError,
  ReferenceNotFoundError,
  RetentionIncompleteError,
  StoreError,
  UnknownProviderError,
} from "./errors.js";
// Interfaces
export type {
  ChunkingProvider,
  EmbeddingProvider,
  FilterModelContext,
  FilterModelProvider,
  FtsContext,
  FtsStrategy,
  LanguageDetector,
  MetadataCatalogProvider,
  Normalizer,
  QueryTranslator,
  RagDatabase,
  RagLogger,
  RagSpan,
  RagTracer,
  RerankerProvider,
  Segmenter,
  SqlClient,
  StopWordsProvider,
  SynonymProvider,
  TextChunker,
  TransactionProvider,
} from "./interfaces.js";
export { detectLanguage } from "./language.js";
// Utilities
export { applyLinearFusion } from "./linearFusion.js";
export {
  AttributeValidationError,
  DEFAULT_ATTRIBUTE_LIMITS,
  GLOBAL_NS,
  normalizeAttributes,
  parseAttributes,
  serializeAttributes,
} from "./metadata/attributes.js";
export type {
  FilterValidationOptions,
  ResolvedCondition,
  ValidatedFilter,
} from "./metadata/filterSchema.js";
export {
  assertValidFilter,
  DEFAULT_FILTER_LIMITS,
  FILTER_GENERATION_SCHEMA,
  FILTER_JSON_SCHEMA,
  FilterValidationError,
  validateFilter,
} from "./metadata/filterSchema.js";
export type { MigrateOptions } from "./migrate.js";
export { ragMigrate } from "./migrate.js";
export type { ArabicNormalizeOptions } from "./normalize.js";
export { LanguageNormalizer, normalizeForLanguage } from "./normalize.js";
export { stripTrailingPunctuation, TRAILING_PUNCTUATION } from "./punctuation.js";
export type { RagExporterConfig } from "./RagExporter.js";
export { RagExporter } from "./RagExporter.js";
export type { IndexTextOptions, RagIndexerConfig } from "./RagIndexer.js";
export { RagIndexer } from "./RagIndexer.js";
export type { RagPipelineConfig } from "./RagPipeline.js";
export { RagPipeline } from "./RagPipeline.js";
export type { LanguageRecommendation } from "./recommend.js";
export { recommendForLanguage } from "./recommend.js";
export { applyRRF } from "./rrf.js";
export { removeStopWords } from "./stopWords.js";
export type {
  AdoptDefinition,
  FinalizeOptions,
  StoreDefinition,
  StoreManagerOptions,
} from "./stores/StoreManager.js";
export { StoreManager } from "./stores/StoreManager.js";
export { buildBm25Query, buildFtsQuery, expandQueryWithSynonyms } from "./synonymExpander.js";
// Types
export type {
  AttributeFormat,
  AttributeInput,
  AttributeLimits,
  AttributeOutput,
  AttributeType,
  CatalogKey,
  Chunk,
  DeleteOlderThanParams,
  ExportPage,
  ExportRow,
  ExportVectorsOptions,
  ExportVectorsParams,
  FilterCondition,
  FilterExpression,
  FilterLimits,
  FilterOp,
  FilterScalar,
  FusionMethod,
  FusionNormalizer,
  HybridSearchParams,
  LanguageFallbackDiagnostics,
  LanguageStepDiagnostics,
  LegName,
  MatchThresholds,
  MetadataCatalog,
  NearDuplicate,
  NearDuplicateOptions,
  RagResult,
  RagSearchOptions,
  RankedCandidate,
  ReferenceMode,
  RegisteredKeyInput,
  SearchDiagnostics,
  SearchLeg,
  SimilarToOptions,
  SourceReference,
  StopWordRow,
  StoredAttributeEntry,
  SynonymLookup,
  SynonymRow,
  VectorReference,
  VectorSearchOptions,
  VectorSearchParams,
} from "./types.js";

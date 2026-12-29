import type {
  EmbeddingProvider,
  FilterModelProvider,
  FtsStrategy,
  LanguageDetector,
  Normalizer,
  QueryTranslator,
  RagLogger,
  RerankerProvider,
  Segmenter,
  TextChunker,
} from "../interfaces.js";
import type { AttributeLimits, FilterLimits, RagSearchOptions } from "../types.js";

export interface Connection {
  baseUrl: string;
  /**
   * More servers running the same model as `baseUrl`, sharing its `apiKey`. Only for providers that
   * set `supportsReplicas` (built in: `llama-cpp`); any other refuses the connection.
   */
  replicaUrls?: readonly string[];
  apiKey?: string;
}
export type ConnectionSource =
  | Record<string, Connection>
  | ((name: string) => Connection | Promise<Connection>);

export interface ProviderMap {
  embedder: EmbeddingProvider;
  chunker: TextChunker;
  reranker: RerankerProvider;
  normalizer: Normalizer;
  segmenter: Segmenter;
  fts: FtsStrategy;
  filterModel: FilterModelProvider;
  languageDetector: LanguageDetector;
  queryTranslator: QueryTranslator;
}
export type ProviderKind = keyof ProviderMap;
export interface ProviderRef {
  type: string;
  connection?: string;
  options?: Record<string, unknown>;
}
export interface ProviderContext {
  connection?: Connection;
  segmenter?: Segmenter;
  logger?: RagLogger;
}
export interface ProviderDefinition<K extends ProviderKind, O = unknown> {
  /** Validates options; throws an Error naming the bad option. */
  parse(options: Record<string, unknown>): O;
  create(options: O, ctx: ProviderContext): ProviderMap[K] | Promise<ProviderMap[K]>;
  /** Options that affect stored data. Omitted: all of them. */
  dataOptions?: readonly string[];
  /** True when a config must name a connection. */
  requiresConnection?: boolean;
  /** True when the provider uses the connection's `replicaUrls`. Omitted: a list is refused. */
  supportsReplicas?: boolean;
  /** Rules that depend on the store, run on save, activate and load. Throws naming the option. */
  check?(options: O, context: { segmenter: boolean }): void;
  /** A database feature this provider needs: without it, a config using it cannot be activated. */
  requiresFeature?: keyof StoreFeatures;
}
export interface StoreProviders {
  embedder: ProviderRef;
  normalizer?: ProviderRef;
  segmenter?: ProviderRef;
}
export interface StoreFeatures {
  rls: boolean;
  forceRls: boolean;
  cjk: boolean;
  bm25: boolean;
  vectorchord: boolean;
}
export interface StoreRecord {
  name: string;
  tableName: string;
  dimensions: number;
  providers: StoreProviders;
  status: "loading" | "ready";
  schemaVersion: number;
}
/** RagSearchOptions that can be saved; vectorMinScore is required. */
export type SearchDefaults = Omit<RagSearchOptions, "normalizer" | "sourceIds" | "filter">;
export interface PipelineConfig {
  schemaVersion: 1;
  store: string;
  database?: {
    fts?: ProviderRef;
    ivfflatProbes?: number;
    ivfflatIterativeScan?: "off" | "relaxed_order";
    ivfflatMaxProbes?: number;
  };
  index: { chunker: ProviderRef; attributeLimits?: Partial<AttributeLimits> };
  search: {
    reranker?: ProviderRef;
    filterModel?: ProviderRef;
    languageDetector?: ProviderRef;
    queryTranslator?: ProviderRef;
    stopWords?: boolean;
    synonyms?: boolean; // default true
    filterTimeoutMs?: number;
    filterLimits?: Partial<FilterLimits>;
    languageDetectionTimeoutMs?: number;
    queryTranslationTimeoutMs?: number;
    defaults: SearchDefaults & { vectorMinScore: number };
  };
}
export interface PipelineConfigVersion {
  tenantId: string;
  name: string;
  version: number;
  config: PipelineConfig;
  active: boolean;
  createdAt: Date;
}

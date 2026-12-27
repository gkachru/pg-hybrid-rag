import { CachingMetadataCatalog } from "../adapters/CachingMetadataCatalog.js";
import { CachingStopWordsLoader } from "../adapters/CachingStopWordsLoader.js";
import { CachingSynonymLoader } from "../adapters/CachingSynonymLoader.js";
import { PostgresRagDatabase } from "../adapters/PostgresRagDatabase.js";
import { DEFAULT_INDEX_PREFIX, DEFAULT_TABLE } from "../adapters/tableName.js";
import { ConfigNotFoundError, ConfigValidationError, StoreError } from "../errors.js";
import type {
  Normalizer,
  RagLogger,
  RagTracer,
  StopWordsProvider,
  SynonymProvider,
  TransactionProvider,
} from "../interfaces.js";
import { RagIndexer } from "../RagIndexer.js";
import { RagPipeline } from "../RagPipeline.js";
import { readFeatures, readStore } from "../stores/storeRows.js";
import { buildProviders, type ProviderBuilder, type SegmenterContext } from "./buildProviders.js";
import { PipelineConfigStore } from "./PipelineConfigStore.js";
import type { ProviderRegistry } from "./registry.js";
import type {
  ConnectionSource,
  PipelineConfigVersion,
  ProviderKind,
  ProviderMap,
  ProviderRef,
  StoreRecord,
} from "./types.js";

const DEFAULT_CACHE_TTL_MS = 30_000;

export interface PipelineFactoryConfig {
  registry: ProviderRegistry;
  connections?: ConnectionSource;
  /** A provider, or a per-tenant one (needed with RLS). */
  txProvider: TransactionProvider | ((tenantId: string) => TransactionProvider);
  /** false when the provider already opens a transaction. Default: true. */
  manageTransaction?: boolean;
  /** How long the active version and store rows are cached. Default 30_000. */
  cacheTtlMs?: number;
  logger?: RagLogger;
  tracer?: RagTracer;
  /** Replaces the built-in per-tenant stop words loader. */
  stopWords?: StopWordsProvider;
  /** Replaces the built-in per-tenant synonym loader. */
  synonyms?: SynonymProvider;
  /** @internal Test seam for the config and store readers. Not part of the public API. */
  delegates?: {
    configs?: Pick<PipelineConfigStore, "get">;
    readStore?: typeof readStore;
    readFeatures?: typeof readFeatures;
  };
}

export interface LoadedPipeline {
  indexer: RagIndexer;
  pipeline: RagPipeline;
  db: PostgresRagDatabase;
  version: number;
  store: StoreRecord;
}

/** Promises by key, kept while pending and then for `ttlMs`. A rejection is never kept. */
class PromiseCache<T> {
  private entries = new Map<string, { promise: Promise<T>; loadedAt?: number }>();

  constructor(private readonly ttlMs: number) {}

  get(key: string, load: () => Promise<T>): Promise<T> {
    const cached = this.entries.get(key);
    if (cached) {
      const { loadedAt } = cached;
      if (loadedAt === undefined || Date.now() - loadedAt < this.ttlMs) return cached.promise;
    }
    const entry: { promise: Promise<T>; loadedAt?: number } = { promise: load() };
    this.entries.set(key, entry);
    entry.promise.then(
      () => {
        entry.loadedAt = Date.now();
      },
      () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return entry.promise;
  }

  /** Drop matching entries. A pending load still resolves for its callers but is not cached. */
  delete(matches: (key: string) => boolean): void {
    for (const key of this.entries.keys()) {
      if (matches(key)) this.entries.delete(key);
    }
  }
}

/** Builds the indexer and search pipeline a tenant's saved config describes. */
export class PipelineFactory {
  private readonly configs: Pick<PipelineConfigStore, "get">;
  private readonly providers: ProviderBuilder;
  private readonly active: PromiseCache<PipelineConfigVersion>;
  /** Saved versions never change, so they are kept until invalidated. */
  private readonly versions = new PromiseCache<PipelineConfigVersion>(Number.POSITIVE_INFINITY);
  private readonly stores: PromiseCache<{ store: StoreRecord; cjk: boolean }>;
  private readonly pipelines = new Map<
    string,
    { signature: string; promise: Promise<LoadedPipeline> }
  >();
  /** The version each (tenant, name) last loaded as the active one. */
  private readonly lastActive = new Map<string, number>();
  /** Bumped by invalidate so a load already in flight does not cache its pipeline. */
  private epoch = 0;
  private warnedAsyncNormalizer = false;

  constructor(private readonly config: PipelineFactoryConfig) {
    const ttlMs = config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.active = new PromiseCache(ttlMs);
    this.stores = new PromiseCache(ttlMs);
    this.providers = buildProviders(config);
    this.configs = config.delegates?.configs ?? new PipelineConfigStore(config);
  }

  /** The active version's pipeline, or that of `options.version` (a draft, or a loading store). */
  async load(
    tenantId: string,
    name: string,
    options: { version?: number } = {},
  ): Promise<LoadedPipeline> {
    const { version } = options;
    const { epoch } = this;
    const fetch = async () => {
      const found = await this.configs.get(tenantId, name, version);
      if (!found) throw new ConfigNotFoundError(tenantId, name, version);
      return found;
    };
    const saved = await (version === undefined
      ? this.active.get(JSON.stringify([tenantId, name]), fetch)
      : this.versions.get(JSON.stringify([tenantId, name, version]), fetch));

    // A row saved by a later library version could mean something this one would get wrong.
    if (saved.config.schemaVersion !== 1) {
      throw new ConfigValidationError([{ path: "schemaVersion", message: "must be one of: 1" }]);
    }
    let state = await this.readStoreState(tenantId, saved.config.store);
    // An active version's store was ready at activation, so a cached "loading" row is out of date.
    if (version === undefined && state.store.status !== "ready") {
      this.stores.delete((key) => key === this.storeKey(tenantId, saved.config.store));
      state = await this.readStoreState(tenantId, saved.config.store);
    }
    const { store, cjk } = state;
    if (version === undefined && store.status !== "ready") {
      throw new StoreError(store.name, "is still loading");
    }

    if (version === undefined && epoch === this.epoch) {
      this.dropSuperseded(tenantId, name, saved.version);
    }

    // The signature rebuilds the pipeline once a re-read store row differs.
    const key = JSON.stringify([tenantId, name, saved.version]);
    const signature = JSON.stringify([store, cjk]);
    const cached = this.pipelines.get(key);
    if (cached?.signature === signature) return cached.promise;
    const entry = { signature, promise: this.build(tenantId, saved, store, cjk) };
    if (epoch !== this.epoch) return entry.promise;
    this.pipelines.set(key, entry);
    entry.promise.catch(() => {
      if (this.pipelines.get(key) === entry) this.pipelines.delete(key);
    });
    return entry.promise;
  }

  /** Forget cached rows and pipelines: all of them, a tenant's, or one config's. */
  invalidate(tenantId?: string, name?: string): void {
    this.epoch++;
    const matches = (key: string) => {
      if (tenantId === undefined) return true;
      const [tenant, config] = JSON.parse(key) as string[];
      return tenant === tenantId && (name === undefined || config === name);
    };
    this.active.delete(matches);
    this.versions.delete(matches);
    for (const map of [this.pipelines, this.lastActive]) {
      for (const key of map.keys()) {
        if (matches(key)) map.delete(key);
      }
    }
    this.stores.delete(() => true);
    // Provider instances are shared by tenants; only a full reset re-resolves connections.
    if (tenantId === undefined) this.providers.clear();
  }

  /** Forget the previously active version's pipeline, so activations do not accumulate. */
  private dropSuperseded(tenantId: string, name: string, active: number): void {
    const key = JSON.stringify([tenantId, name]);
    const previous = this.lastActive.get(key);
    if (previous !== undefined && previous !== active) {
      this.pipelines.delete(JSON.stringify([tenantId, name, previous]));
    }
    this.lastActive.set(key, active);
  }

  private txProvider(tenantId: string): TransactionProvider {
    const { txProvider } = this.config;
    return typeof txProvider === "function" ? txProvider(tenantId) : txProvider;
  }

  /** A per-tenant provider may route tenants to different databases, so rows are kept apart. */
  private storeKey(tenantId: string, name: string): string {
    const scope = typeof this.config.txProvider === "function" ? tenantId : null;
    return JSON.stringify([scope, name]);
  }

  private readStoreState(tenantId: string, name: string) {
    return this.stores.get(this.storeKey(tenantId, name), () =>
      this.txProvider(tenantId).withConnection(async (client) => {
        const store = await (this.config.delegates?.readStore ?? readStore)(client, name);
        if (!store) throw new StoreError(name, "does not exist");
        const features = await (this.config.delegates?.readFeatures ?? readFeatures)(client);
        return { store, cjk: features.cjk };
      }),
    );
  }

  private async build(
    tenantId: string,
    saved: PipelineConfigVersion,
    store: StoreRecord,
    cjk: boolean,
  ): Promise<LoadedPipeline> {
    const { config } = saved;
    const { search } = config;
    const { logger, tracer, manageTransaction } = this.config;
    const create = <K extends ProviderKind>(
      kind: K,
      ref: ProviderRef | undefined,
      path: string,
      segmenter?: SegmenterContext,
    ): Promise<ProviderMap[K] | undefined> =>
      ref ? this.providers.create(kind, ref, path, segmenter) : Promise.resolve(undefined);

    const segmenterRef = store.providers.segmenter;
    const segmenter = await create("segmenter", segmenterRef, "store.segmenter");
    const [
      embedder,
      normalizer,
      chunker,
      fts,
      reranker,
      filterModel,
      languageDetector,
      queryTranslator,
    ] = await Promise.all([
      this.providers.create("embedder", store.providers.embedder, "store.embedder"),
      create("normalizer", store.providers.normalizer, "store.normalizer"),
      this.providers.create(
        "chunker",
        config.index.chunker,
        "index.chunker",
        segmenterRef && segmenter ? { ref: segmenterRef, instance: segmenter } : undefined,
      ),
      create("fts", config.database?.fts, "database.fts"),
      create("reranker", search.reranker, "search.reranker"),
      create("filterModel", search.filterModel, "search.filterModel"),
      create("languageDetector", search.languageDetector, "search.languageDetector"),
      create("queryTranslator", search.queryTranslator, "search.queryTranslator"),
    ]);

    const txProvider = this.txProvider(tenantId);
    const isDefault = store.name === "default";
    const table = isDefault ? DEFAULT_TABLE : store.tableName;
    const db = new PostgresRagDatabase(txProvider, {
      table,
      indexPrefix: isDefault ? DEFAULT_INDEX_PREFIX : `rs_${store.name}_`,
      cjk,
      fts,
      ivfflatProbes: config.database?.ivfflatProbes,
      ivfflatIterativeScan: config.database?.ivfflatIterativeScan,
      ivfflatMaxProbes: config.database?.ivfflatMaxProbes,
      manageTransaction,
      segmenter,
      embeddingDimensions: store.dimensions,
    });
    const indexer = new RagIndexer({
      tenantId,
      db,
      embedder,
      normalizer,
      segmenter,
      chunker,
      logger,
      attributeLimits: config.index.attributeLimits,
    });
    const pipeline = new RagPipeline({
      tenantId,
      db,
      embedder,
      normalizer,
      segmenter,
      reranker,
      logger,
      tracer,
      filterModel,
      filterLimits: search.filterLimits,
      metadataCatalog: filterModel ? new CachingMetadataCatalog({ txProvider, table }) : undefined,
      languageDetector,
      queryTranslator,
      filterTimeoutMs: search.filterTimeoutMs,
      languageDetectionTimeoutMs: search.languageDetectionTimeoutMs,
      queryTranslationTimeoutMs: search.queryTranslationTimeoutMs,
      stopWords:
        (search.stopWords ?? true)
          ? (this.config.stopWords ??
            new CachingStopWordsLoader({
              txProvider,
              normalizeWord: normalizer && this.wordNormalizer(normalizer),
            }))
          : undefined,
      synonyms:
        (search.synonyms ?? true)
          ? (this.config.synonyms ?? new CachingSynonymLoader({ txProvider }))
          : undefined,
      searchDefaults: search.defaults,
    });
    return { indexer, pipeline, db, version: saved.version, store };
  }

  /** Stop words load synchronously, so an async normalizer cannot be applied to them. */
  private wordNormalizer(normalizer: Normalizer): (word: string, language: string) => string {
    return (word, language) => {
      const result = normalizer.normalize(word, language);
      if (typeof result === "string") return result;
      result.catch(() => {});
      if (!this.warnedAsyncNormalizer) {
        this.warnedAsyncNormalizer = true;
        this.config.logger?.warn({}, "Stop words are not normalized: the normalizer is async");
      }
      return word;
    };
  }
}

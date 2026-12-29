import { CachingMetadataCatalog } from "../adapters/CachingMetadataCatalog.js";
import { CachingStopWordsLoader } from "../adapters/CachingStopWordsLoader.js";
import { CachingSynonymLoader } from "../adapters/CachingSynonymLoader.js";
import { PostgresRagDatabase } from "../adapters/PostgresRagDatabase.js";
import { ConfigNotFoundError, ConfigValidationError, StoreError } from "../errors.js";
import type {
  Normalizer,
  RagLogger,
  RagTracer,
  StopWordsProvider,
  SynonymProvider,
  TransactionProvider,
} from "../interfaces.js";
import { PromiseCache } from "../promiseCache.js";
import { RagIndexer } from "../RagIndexer.js";
import { RagPipeline } from "../RagPipeline.js";
import { resolveStoreTable } from "../stores/storeDdl.js";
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
import { checkStoreRules, validateConfig } from "./validateConfig.js";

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
}

export interface LoadedPipeline {
  indexer: RagIndexer;
  pipeline: RagPipeline;
  db: PostgresRagDatabase;
  version: number;
  store: StoreRecord;
}

/** Builds the indexer and search pipeline a tenant's saved config describes. */
export class PipelineFactory {
  private readonly configs: PipelineConfigStore;
  private readonly providers: ProviderBuilder;
  private readonly active: PromiseCache<PipelineConfigVersion>;
  /** Saved versions never change, so they are kept until invalidated. */
  private readonly versions: PromiseCache<PipelineConfigVersion>;
  private readonly stores: PromiseCache<{ store: StoreRecord; cjk: boolean }>;
  /** Tagged with the store row each was built from. */
  private readonly pipelines: PromiseCache<LoadedPipeline>;
  /** The version each (tenant, name) last loaded as the active one. */
  private readonly lastActive = new Map<string, number>();
  private warnedAsyncNormalizer = false;

  /** `internals` is for tests: `pendingMs` shortens how long a pending load is shared. */
  constructor(
    private readonly config: PipelineFactoryConfig,
    internals: { pendingMs?: number } = {},
  ) {
    const ttlMs = config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    const { pendingMs } = internals;
    this.active = new PromiseCache(ttlMs, pendingMs);
    this.versions = new PromiseCache(Number.POSITIVE_INFINITY, pendingMs);
    this.stores = new PromiseCache(ttlMs, pendingMs);
    this.pipelines = new PromiseCache(Number.POSITIVE_INFINITY, pendingMs);
    const { registry, connections, logger } = config;
    this.providers = buildProviders({ registry, connections, logger, pendingMs });
    this.configs = new PipelineConfigStore(config);
  }

  /**
   * The active version's pipeline, or that of `options.version` (a draft, or a loading store).
   * `fresh` reads the config and store rows from the database instead of the cache, so that a
   * write made right after an activation in another process reaches the new store.
   */
  async load(
    tenantId: string,
    name: string,
    options: { version?: number; fresh?: boolean } = {},
  ): Promise<LoadedPipeline> {
    const { version, fresh = false } = options;
    const fetch = async () => {
      const found = await this.configs.get(tenantId, name, version);
      if (!found) throw new ConfigNotFoundError(tenantId, name, version);
      return found;
    };
    const configCache = version === undefined ? this.active : this.versions;
    const configKey = JSON.stringify(
      version === undefined ? [tenantId, name] : [tenantId, name, version],
    );
    const configLoad = fresh
      ? configCache.refresh(configKey, fetch)
      : configCache.get(configKey, fetch);
    const saved = await configLoad;

    // A row saved by a later library version could mean something this one would get wrong.
    if (saved.config.schemaVersion !== 1) {
      throw new ConfigValidationError([{ path: "schemaVersion", message: "must be one of: 1" }]);
    }
    const storeKey = this.storeKey(tenantId, saved.config.store);
    let storeLoad = this.readStoreState(tenantId, saved.config.store, fresh);
    let state = await storeLoad;
    // An active version's store was ready at activation, so a cached "loading" row is out of date.
    if (version === undefined && state.store.status !== "ready") {
      storeLoad = this.readStoreState(tenantId, saved.config.store, true);
      state = await storeLoad;
    }
    const { store, cjk } = state;
    if (version === undefined && store.status !== "ready") {
      throw new StoreError(store.name, "is still loading");
    }

    // A load that was replaced or invalidated while it ran must not overwrite what came after it.
    const current =
      configCache.holds(configKey, configLoad) && this.stores.holds(storeKey, storeLoad);
    if (version === undefined && current) this.dropSuperseded(tenantId, name, saved.version);

    // The tag rebuilds the pipeline once a re-read store row differs.
    const key = JSON.stringify([tenantId, name, saved.version]);
    const signature = JSON.stringify([store, cjk]);
    const build = () => this.build(tenantId, saved, store, cjk);
    if (current) return this.pipelines.get(key, build, signature);
    return this.pipelines.peek(key, signature) ?? build();
  }

  /** Forget cached rows and pipelines: all of them, a tenant's, or one config's. */
  invalidate(tenantId?: string, name?: string): void {
    const matches = (key: string) => {
      if (tenantId === undefined) return true;
      const [tenant, config] = JSON.parse(key) as string[];
      return tenant === tenantId && (name === undefined || config === name);
    };
    this.active.delete(matches);
    this.versions.delete(matches);
    this.pipelines.delete(matches);
    for (const key of this.lastActive.keys()) {
      if (matches(key)) this.lastActive.delete(key);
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
      const old = JSON.stringify([tenantId, name, previous]);
      this.pipelines.delete((cached) => cached === old);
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

  private readStoreState(tenantId: string, name: string, fresh: boolean) {
    const read = () =>
      this.txProvider(tenantId).withConnection(async (client) => {
        const store = await readStore(client, name);
        if (!store) throw new StoreError(name, "does not exist");
        const features = await readFeatures(client);
        return { store, cjk: features.cjk };
      });
    const key = this.storeKey(tenantId, name);
    return fresh ? this.stores.refresh(key, read) : this.stores.get(key, read);
  }

  private async build(
    tenantId: string,
    saved: PipelineConfigVersion,
    store: StoreRecord,
    cjk: boolean,
  ): Promise<LoadedPipeline> {
    const { registry, logger, tracer, manageTransaction } = this.config;
    // A row may not come from `save()`, so it is checked here, once per built pipeline.
    const config = validateConfig(saved.config, registry);
    checkStoreRules(config, registry, store);
    const { search } = config;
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
    const { table, indexPrefix } = resolveStoreTable(store.name);
    const db = new PostgresRagDatabase(txProvider, {
      table,
      indexPrefix,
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

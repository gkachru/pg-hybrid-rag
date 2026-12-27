import { ConfigValidationError } from "../errors.js";
import type { RagLogger, Segmenter } from "../interfaces.js";
import type { ProviderRegistry } from "./registry.js";
import type {
  Connection,
  ConnectionSource,
  ProviderContext,
  ProviderKind,
  ProviderMap,
  ProviderRef,
} from "./types.js";

export interface BuildProvidersOptions {
  registry: ProviderRegistry;
  connections?: ConnectionSource;
  logger?: RagLogger;
}

/** The store's segmenter, handed to chunker definitions. */
export interface SegmenterContext {
  ref: ProviderRef;
  instance: Segmenter;
}

export interface ProviderBuilder {
  /**
   * The provider a ref names, shared by every caller with the same kind, ref and (chunkers)
   * segmenter ref. `path` is the ref's place in the config, used in errors.
   */
  create<K extends ProviderKind>(
    kind: K,
    ref: ProviderRef,
    path: string,
    segmenter?: SegmenterContext,
  ): Promise<ProviderMap[K]>;
  clear(): void;
}

export function buildProviders(options: BuildProvidersOptions): ProviderBuilder {
  const cache = new Map<string, Promise<unknown>>();

  async function connect(name: string, path: string): Promise<Connection> {
    const fail = (message: string) =>
      new ConfigValidationError([{ path: `${path}.connection`, message }]);
    const source = options.connections;
    let connection: Connection | undefined;
    if (typeof source === "function") {
      try {
        connection = await source(name);
      } catch {
        // The source's own message is dropped: it may carry a secret.
        throw fail(`connection "${name}" could not be resolved`);
      }
    } else if (source && Object.hasOwn(source, name)) {
      connection = source[name];
    }
    if (!connection) throw fail(`unknown connection "${name}"`);
    return connection;
  }

  async function build<K extends ProviderKind>(
    kind: K,
    ref: ProviderRef,
    path: string,
    segmenter?: SegmenterContext,
  ): Promise<ProviderMap[K]> {
    const definition = options.registry.get(kind, ref.type);
    const ctx: ProviderContext = {};
    if (ref.connection !== undefined) ctx.connection = await connect(ref.connection, path);
    if (segmenter) ctx.segmenter = segmenter.instance;
    if (options.logger) ctx.logger = options.logger;
    // A copy: `ref` is a cached row, and a custom parse may change what it is given.
    const parsed = definition.parse(structuredClone(ref.options ?? {}));
    return (await definition.create(parsed, ctx)) as ProviderMap[K];
  }

  return {
    create<K extends ProviderKind>(
      kind: K,
      ref: ProviderRef,
      path: string,
      segmenter?: SegmenterContext,
    ): Promise<ProviderMap[K]> {
      const key = JSON.stringify([kind, ref, segmenter?.ref ?? null]);
      const cached = cache.get(key);
      if (cached) return cached as Promise<ProviderMap[K]>;
      const promise = build(kind, ref, path, segmenter);
      cache.set(key, promise);
      promise.catch(() => {
        if (cache.get(key) === promise) cache.delete(key);
      });
      return promise;
    },
    clear: () => cache.clear(),
  };
}

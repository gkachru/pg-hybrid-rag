import { ConfigValidationError } from "../errors.js";
import type { RagLogger, Segmenter } from "../interfaces.js";
import { PromiseCache } from "../promiseCache.js";
import { isConnectionName } from "./providerRef.js";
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
  /** How long a pending build is shared. Tests shorten it. */
  pendingMs?: number;
}

/** What an HTTP header value may hold. */
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

/**
 * fetch strips trailing whitespace, and keys read from secret files often end with a newline.
 * A leading line break stays inside the value, after "Bearer ".
 */
function isHeaderKey(apiKey: string): boolean {
  return HEADER_VALUE.test(apiKey.replace(/[\t\n\r ]+$/, ""));
}

function isServiceUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const { protocol, username, password } = new URL(value);
    return (protocol === "http:" || protocol === "https:") && username === "" && password === "";
  } catch {
    return false;
  }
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
  const cache = new PromiseCache<unknown>(Number.POSITIVE_INFINITY, options.pendingMs);

  async function connect(
    name: string,
    path: string,
    supportsReplicas: boolean,
  ): Promise<Connection> {
    const fail = (message: string) =>
      new ConfigValidationError([{ path: `${path}.connection`, message }]);
    // Checked again here: store rows and rows written by hand did not pass `validateConfig`.
    if (!isConnectionName(name)) throw fail("is not a valid connection name");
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
    // No values in these messages: a base URL or key is a secret.
    const { baseUrl, replicaUrls, apiKey } = connection;
    if (!isServiceUrl(baseUrl)) throw fail("baseUrl must be an http(s) URL without credentials");
    if (replicaUrls !== undefined) {
      // Spread, because `every` skips the holes of a sparse array.
      if (!Array.isArray(replicaUrls) || ![...replicaUrls].every(isServiceUrl)) {
        throw fail("replicaUrls must be an array of http(s) URLs without credentials");
      }
      // Refused rather than ignored: the extra servers would sit idle without a sign.
      if (replicaUrls.length > 0 && !supportsReplicas) {
        throw fail("replicaUrls is not supported by this provider type");
      }
    }
    if (apiKey !== undefined && !(typeof apiKey === "string" && isHeaderKey(apiKey))) {
      throw fail("apiKey must be a string that is valid in a header");
    }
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
    if (ref.connection !== undefined) {
      ctx.connection = await connect(ref.connection, path, definition.supportsReplicas === true);
    }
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
      return cache.get(key, () => build(kind, ref, path, segmenter)) as Promise<ProviderMap[K]>;
    },
    clear: () => cache.delete(() => true),
  };
}

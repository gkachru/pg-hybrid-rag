import { CohereCompatibleReranker } from "../adapters/CohereCompatibleReranker.js";
import { EldLanguageDetector, type EldLike } from "../adapters/EldLanguageDetector.js";
import { Bm25Fts } from "../adapters/fts/Bm25Fts.js";
import { TsvectorFts } from "../adapters/fts/TsvectorFts.js";
import { IntlSegmenterAdapter } from "../adapters/IntlSegmenter.js";
import { LlamaCppReranker } from "../adapters/LlamaCppReranker.js";
import { OpenAiCompatibleEmbedder } from "../adapters/OpenAiCompatibleEmbedder.js";
import { OpenAiCompatibleFilterModel } from "../adapters/OpenAiCompatibleFilterModel.js";
import { OpenAiCompatibleTranslator } from "../adapters/OpenAiCompatibleTranslator.js";
import { TeiReranker } from "../adapters/TeiReranker.js";
import { Chunker } from "../Chunker.js";
import { LanguageNormalizer } from "../normalize.js";
import { type OptionProblem, type OptionSpec, OptionsError, parseOptions } from "./parseOptions.js";
import type { ProviderRegistry } from "./registry.js";
import type { Connection, ProviderContext, ProviderDefinition, ProviderKind } from "./types.js";

type Options = Record<string, unknown>;
type Definition<K extends ProviderKind> = ProviderDefinition<K, Options>;

/** Tokens per chunk when a segmenter is set and the config names no size. */
const DEFAULT_SEGMENTED_TOKEN_LIMIT = 512;
/** `Chunker`'s own default size and overlap, which the overlap limit has to assume. */
const DEFAULT_CHUNK_SIZE = 512;
const DEFAULT_OVERLAP = 75;

function define<K extends ProviderKind>(
  spec: Record<string, OptionSpec>,
  create: Definition<K>["create"],
  extra: Partial<Definition<K>> = {},
): Definition<K> {
  return { parse: (raw) => parseOptions(raw, spec), create, ...extra };
}

/** A definition for a provider that calls the service named by the ref's connection. */
function defineRemote<K extends ProviderKind>(
  spec: Record<string, OptionSpec>,
  create: (options: Options, connection: Connection) => ReturnType<Definition<K>["create"]>,
  extra: Partial<Definition<K>> = {},
): Definition<K> {
  const withConnection = (options: Options, ctx: ProviderContext) => {
    if (!ctx.connection) throw new Error("this provider needs a connection");
    return create(options, ctx.connection);
  };
  return define<K>(spec, withConnection, { requiresConnection: true, ...extra });
}

const model: OptionSpec = { type: "string", required: true };
const count: OptionSpec = { type: "integer", min: 1 };
const nonNegative: OptionSpec = { type: "integer", min: 0 };
/** setTimeout fires immediately for delays above 2^31-1 ms. */
const delayMs: OptionSpec = { type: "integer", min: 0, max: 2_147_483_647 };
// The limits below keep a saved config from asking for unbounded work. Classes built directly
// in code are not limited.
const requestOptions: Record<string, OptionSpec> = {
  timeoutMs: delayMs,
  maxRetries: { type: "integer", min: 0, max: 10 },
  retryBaseDelayMs: { type: "integer", min: 0, max: 60_000 },
};
const batchSize: OptionSpec = { type: "integer", min: 1, max: 2048 };

// The casts below are safe: `parseOptions` has checked each option against the spec.

const embedder = defineRemote<"embedder">(
  {
    model,
    queryPrefix: { type: "string", required: true, allowEmpty: true },
    documentPrefix: { type: "string", required: true, allowEmpty: true },
    batchSize,
    concurrency: { type: "integer", min: 1, max: 64 },
    ...requestOptions,
  },
  (options, { baseUrl, apiKey = "" }) =>
    new OpenAiCompatibleEmbedder({
      ...(options as { model: string }),
      baseUrl,
      apiKey,
    }),
  { dataOptions: ["model", "queryPrefix", "documentPrefix"] },
);

const chunkerSpec: Record<string, OptionSpec> = {
  chunkSize: count,
  tokenLimit: count,
  overlap: nonNegative,
};

const chunker: Definition<"chunker"> = {
  parse(raw) {
    const options = parseOptions(raw, chunkerSpec);
    if (options.chunkSize !== undefined && options.tokenLimit !== undefined) {
      throw new Error('options "chunkSize" and "tokenLimit" cannot both be set');
    }
    // A larger overlap repeats most of each chunk in the next. `tokenLimit` itself is the size in
    // characters for a language without a ratio, the smallest it can give.
    const { chunkSize, tokenLimit, overlap } = options as Record<string, number | undefined>;
    const size = chunkSize ?? tokenLimit ?? DEFAULT_CHUNK_SIZE;
    if ((overlap ?? DEFAULT_OVERLAP) * 2 > size) {
      const message = `option "overlap" (default ${DEFAULT_OVERLAP}) must be at most half of the chunk size ${size}`;
      throw new OptionsError([{ option: "overlap", message }]);
    }
    return options;
  },
  check(options, { segmenter }) {
    if (segmenter && options.chunkSize !== undefined) {
      const message = 'cannot be used when the store has a segmenter; use "tokenLimit"';
      throw new OptionsError([{ option: "chunkSize", message }]);
    }
  },
  create(options, { segmenter }) {
    const { chunkSize, tokenLimit, overlap } = options as {
      chunkSize?: number;
      tokenLimit?: number;
      overlap?: number;
    };
    // Chunker takes a segmenter only in token-limit mode.
    if (segmenter && chunkSize !== undefined) {
      throw new Error('option "chunkSize" cannot be used with a segmenter; set "tokenLimit"');
    }
    if (!segmenter && tokenLimit === undefined) return new Chunker(chunkSize, overlap);
    const built = new Chunker({
      tokenLimit: tokenLimit ?? DEFAULT_SEGMENTED_TOKEN_LIMIT,
      overlap,
      segmenter,
    });
    if (!segmenter) return built;
    return { chunk: (text, metadata) => built.chunkSegmented(text, metadata) };
  },
};

const filterModelSpec: Record<string, OptionSpec> = {
  model,
  ...requestOptions,
  maxTokens: count,
  systemPrompt: { type: "string" },
};

/** `briefing` is the one nested option, so it is checked against its own spec. */
const filterModel: Definition<"filterModel"> = {
  ...defineRemote<"filterModel">(
    filterModelSpec,
    (options, connection) =>
      new OpenAiCompatibleFilterModel({ ...(options as { model: string }), ...connection }),
  ),
  parse(raw) {
    const { briefing, ...rest } = raw;
    const problems: OptionProblem[] = [];
    let options: Options = {};
    try {
      options = parseOptions(rest, filterModelSpec);
    } catch (err) {
      problems.push(...(err as OptionsError).problems);
    }
    if (briefing !== undefined) {
      try {
        options.briefing = parseBriefing(briefing);
      } catch (err) {
        problems.push({ option: "briefing", message: (err as Error).message });
      }
    }
    if (problems.length > 0) throw new OptionsError(problems);
    return options;
  },
};

function parseBriefing(briefing: unknown): Options {
  if (typeof briefing !== "object" || briefing === null || Array.isArray(briefing)) {
    throw new Error('option "briefing" must be an object');
  }
  try {
    return parseOptions(briefing as Options, { maxKeys: count, maxValuesPerKey: count });
  } catch (err) {
    throw new Error(`option "briefing": ${(err as Error).message}`);
  }
}

/** Registers the providers that ship with the library. */
export function registerBuiltIns(registry: ProviderRegistry): void {
  registry.register("embedder", "openai-compatible", embedder);
  registry.register("chunker", "built-in", chunker);
  registry.register(
    "reranker",
    "cohere-compatible",
    defineRemote<"reranker">(
      { model, ...requestOptions },
      (options, connection) =>
        new CohereCompatibleReranker({ ...(options as { model: string }), ...connection }),
    ),
  );
  registry.register(
    "reranker",
    "tei",
    defineRemote<"reranker">(
      { batchSize, ...requestOptions },
      (options, connection) => new TeiReranker({ ...options, ...connection }),
    ),
  );
  registry.register(
    "reranker",
    "llama-cpp",
    defineRemote<"reranker">(
      { model: { type: "string" }, normalizeScores: { type: "boolean" }, ...requestOptions },
      (options, { baseUrl, replicaUrls = [], apiKey }) =>
        new LlamaCppReranker({ ...options, baseUrl: [baseUrl, ...replicaUrls], apiKey }),
      { supportsReplicas: true },
    ),
  );
  registry.register(
    "normalizer",
    "language",
    define<"normalizer">(
      { foldAlefMaqsura: { type: "boolean" }, foldTaaMarbuta: { type: "boolean" } },
      (options) => new LanguageNormalizer(options),
    ),
  );
  registry.register(
    "segmenter",
    "intl",
    define<"segmenter">(
      { languages: { type: "string[]", required: true } },
      (options) => new IntlSegmenterAdapter(options as { languages: string[] }),
    ),
  );
  registry.register(
    "fts",
    "tsvector",
    define<"fts">({}, () => new TsvectorFts()),
  );
  registry.register(
    "fts",
    "bm25",
    define<"fts">({}, () => new Bm25Fts(), { requiresFeature: "bm25" }),
  );
  registry.register("filterModel", "openai-compatible", filterModel);
  registry.register(
    "queryTranslator",
    "openai-compatible",
    defineRemote<"queryTranslator">(
      { model, maxTokens: count, systemPrompt: { type: "string" } },
      (options, connection) =>
        new OpenAiCompatibleTranslator({ ...(options as { model: string }), ...connection }),
    ),
  );
}

/** Language detector over the app's own `eld` instance; register it as `languageDetector`. */
export function eldDefinition(eld: EldLike): ProviderDefinition<"languageDetector", Options> {
  const spec: Record<string, OptionSpec> = { languages: { type: "string[]", required: true } };
  return {
    parse(raw) {
      const options = parseOptions(raw, spec);
      if ((options.languages as string[]).length === 0) {
        const message = 'option "languages" must not be empty';
        throw new OptionsError([{ option: "languages", message }]);
      }
      return options;
    },
    create: (options) => new EldLanguageDetector({ eld, languages: options.languages as string[] }),
  };
}

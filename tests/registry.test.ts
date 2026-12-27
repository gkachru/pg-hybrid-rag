import { afterEach, describe, expect, it, mock } from "bun:test";
import { CohereCompatibleReranker } from "../src/adapters/CohereCompatibleReranker.js";
import type { EldLike } from "../src/adapters/EldLanguageDetector.js";
import { Bm25Fts } from "../src/adapters/fts/Bm25Fts.js";
import { TsvectorFts } from "../src/adapters/fts/TsvectorFts.js";
import { LlamaCppReranker } from "../src/adapters/LlamaCppReranker.js";
import { TeiReranker } from "../src/adapters/TeiReranker.js";
import { Chunker } from "../src/Chunker.js";
import { eldDefinition } from "../src/config/definitions.js";
import { createDefaultRegistry, ProviderRegistry } from "../src/config/registry.js";
import type { ProviderContext, ProviderKind } from "../src/config/types.js";
import { UnknownProviderError } from "../src/errors.js";
import type { Segmenter } from "../src/interfaces.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const connection = { baseUrl: "http://x", apiKey: "k" };
const build = async (
  kind: ProviderKind,
  type: string,
  options: Record<string, unknown>,
  ctx: ProviderContext = { connection },
) => {
  const definition = createDefaultRegistry().get(kind, type);
  return definition.create(definition.parse(options), ctx);
};
const embedderOptions = { model: "a", queryPrefix: "", documentPrefix: "" };

describe("ProviderRegistry", () => {
  it("test_duplicate_register_throws", () => {
    const registry = createDefaultRegistry();
    const definition = registry.get("reranker", "tei");
    expect(() => registry.register("reranker", "tei", definition)).toThrow(/already registered/);
    registry.register("reranker", "other", definition);
    expect(registry.get("reranker", "other")).toBe(definition);
  });

  it("lists the registered names for an unknown one", () => {
    expect(() => createDefaultRegistry().get("reranker", "nope")).toThrow(
      new UnknownProviderError("reranker", "nope", ["cohere-compatible", "tei", "llama-cpp"])
        .message,
    );
    expect(() => createDefaultRegistry().get("languageDetector", "eld")).toThrow(/none/);
  });

  it("registers exactly the spec's built-ins", () => {
    const registry = createDefaultRegistry();
    const builtIns: Array<[ProviderKind, string]> = [
      ["embedder", "openai-compatible"],
      ["chunker", "built-in"],
      ["reranker", "cohere-compatible"],
      ["reranker", "tei"],
      ["reranker", "llama-cpp"],
      ["normalizer", "language"],
      ["segmenter", "intl"],
      ["fts", "tsvector"],
      ["fts", "bm25"],
      ["filterModel", "openai-compatible"],
      ["queryTranslator", "openai-compatible"],
    ];
    for (const [kind, type] of builtIns) expect(registry.get(kind, type)).toBeDefined();
  });

  it("requires a connection only for HTTP providers", () => {
    const registry = createDefaultRegistry();
    for (const [kind, type] of [
      ["embedder", "openai-compatible"],
      ["reranker", "cohere-compatible"],
      ["reranker", "tei"],
      ["reranker", "llama-cpp"],
      ["filterModel", "openai-compatible"],
      ["queryTranslator", "openai-compatible"],
    ] as const) {
      expect(registry.get(kind, type).requiresConnection).toBe(true);
    }
    expect(registry.get("chunker", "built-in").requiresConnection).toBeUndefined();
  });

  it("refuses apiKey and baseUrl with a hint", () => {
    const registry = createDefaultRegistry();
    for (const key of ["apiKey", "baseUrl"]) {
      expect(() =>
        registry.get("embedder", "openai-compatible").parse({ ...embedderOptions, [key]: "v" }),
      ).toThrow(/connection/);
    }
  });
});

describe("dataOptionsChanged", () => {
  const registry = createDefaultRegistry();
  const ref = (options?: Record<string, unknown>, type = "openai-compatible") => ({
    type,
    options,
  });

  it("reports only the changed data options", () => {
    expect(
      registry.dataOptionsChanged(
        "embedder",
        ref({ model: "a", batchSize: 8 }),
        ref({ model: "b", batchSize: 16 }),
      ),
    ).toEqual(["model"]);
    expect(registry.get("embedder", "openai-compatible").dataOptions).toEqual([
      "model",
      "queryPrefix",
      "documentPrefix",
    ]);
  });

  it("test_omitted_dataOptions_means_all, compared deeply", () => {
    const a = ref({ languages: ["th"], x: 1 }, "intl");
    expect(
      registry.dataOptionsChanged("segmenter", a, ref({ languages: ["th"], x: 1 }, "intl")),
    ).toEqual([]);
    expect(registry.dataOptionsChanged("segmenter", a, ref({ languages: ["ja"] }, "intl"))).toEqual(
      ["languages", "x"],
    );
  });

  it("treats absent and undefined as equal", () => {
    expect(
      registry.dataOptionsChanged(
        "normalizer",
        ref({ foldTaaMarbuta: undefined }, "language"),
        ref(undefined, "language"),
      ),
    ).toEqual([]);
  });

  it("reports a type change", () => {
    expect(registry.dataOptionsChanged("fts", ref({}, "tsvector"), ref({}, "bm25"))).toEqual([
      "type",
    ]);
  });
});

describe("built-in definitions", () => {
  it("requires all three embedder data options and allows empty prefixes", () => {
    const embedder = createDefaultRegistry().get("embedder", "openai-compatible");
    for (const key of ["model", "queryPrefix", "documentPrefix"]) {
      expect(() => embedder.parse({ ...embedderOptions, [key]: undefined })).toThrow(key);
    }
    expect(embedder.parse(embedderOptions)).toEqual(embedderOptions);
    expect(() => embedder.parse({ ...embedderOptions, model: "" })).toThrow(/model/);
  });

  it("works without an apiKey", async () => {
    let body: unknown;
    globalThis.fetch = mock(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return new Response(JSON.stringify({ data: [{ embedding: [1] }] }));
    }) as unknown as typeof fetch;
    const embedder = (await build("embedder", "openai-compatible", embedderOptions, {
      connection: { baseUrl: "http://x" },
    })) as { embedQuery(t: string): Promise<number[]> };
    expect(await embedder.embedQuery("hi")).toEqual([1]);
    expect(body).toEqual({ input: ["hi"], model: "a" });
  });

  it("builds every other built-in", async () => {
    expect(await build("reranker", "cohere-compatible", { model: "m" })).toBeInstanceOf(
      CohereCompatibleReranker,
    );
    expect(await build("reranker", "tei", { timeoutMs: 100 })).toBeInstanceOf(TeiReranker);
    expect(await build("fts", "tsvector", {})).toBeInstanceOf(TsvectorFts);
    expect(await build("fts", "bm25", {})).toBeInstanceOf(Bm25Fts);
    expect(await build("normalizer", "language", { foldTaaMarbuta: false })).toBeDefined();
    expect(await build("segmenter", "intl", { languages: ["th"] })).toBeDefined();
    expect(
      await build("filterModel", "openai-compatible", { model: "m", briefing: { maxKeys: 5 } }),
    ).toBeDefined();
    expect(await build("queryTranslator", "openai-compatible", { model: "m" })).toBeDefined();
  });

  it("builds the llama.cpp reranker and checks its options and connection", async () => {
    for (const options of [{}, { model: "m", normalizeScores: false, timeoutMs: 100 }]) {
      expect(await build("reranker", "llama-cpp", options)).toBeInstanceOf(LlamaCppReranker);
    }
    const definition = createDefaultRegistry().get("reranker", "llama-cpp");
    expect(() => definition.parse({ batchSize: 2 })).toThrow("batchSize");
    expect(() => definition.parse({ normalizeScores: "no" })).toThrow("normalizeScores");
    await expect(build("reranker", "llama-cpp", {}, {})).rejects.toThrow("connection");
  });

  it("validates the nested briefing option", () => {
    const filterModel = createDefaultRegistry().get("filterModel", "openai-compatible");
    for (const briefing of [{ maxKey: 1 }, { maxKeys: 0 }, 3, null, []]) {
      expect(() => filterModel.parse({ model: "m", briefing })).toThrow(/briefing/);
    }
  });

  it("caps timeoutMs at the setTimeout limit", () => {
    const embedder = createDefaultRegistry().get("embedder", "openai-compatible");
    expect(() => embedder.parse({ ...embedderOptions, timeoutMs: 2 ** 31 })).toThrow("timeoutMs");
    expect(embedder.parse({ ...embedderOptions, timeoutMs: 2 ** 31 - 1 })).toBeDefined();
  });

  it("bounds retries, backoff, batch size and concurrency", () => {
    const registry = createDefaultRegistry();
    const embedder = registry.get("embedder", "openai-compatible");
    const limits = { maxRetries: 10, retryBaseDelayMs: 60_000, batchSize: 2048, concurrency: 64 };
    expect(embedder.parse({ ...embedderOptions, ...limits })).toBeDefined();
    for (const [key, max] of Object.entries(limits)) {
      expect(() => embedder.parse({ ...embedderOptions, [key]: max + 1 })).toThrow(key);
    }
    expect(() => registry.get("reranker", "tei").parse({ batchSize: 2049 })).toThrow("batchSize");
    expect(() => registry.get("reranker", "tei").parse({ maxRetries: 11 })).toThrow("maxRetries");
  });

  it("limits the chunk overlap to half of the chunk size", () => {
    const chunker = createDefaultRegistry().get("chunker", "built-in");
    for (const ok of [
      {},
      { chunkSize: 150 },
      { chunkSize: 100, overlap: 50 },
      { tokenLimit: 100, overlap: 50 },
    ]) {
      expect(() => chunker.parse(ok)).not.toThrow();
    }
    for (const bad of [
      { overlap: 257 },
      { chunkSize: 100, overlap: 51 },
      { tokenLimit: 100, overlap: 51 },
      { chunkSize: 149 }, // the default overlap of 75
    ]) {
      expect(() => chunker.parse(bad)).toThrow("overlap");
    }
  });

  it("reports filter model options and briefing problems together", () => {
    const filterModel = createDefaultRegistry().get("filterModel", "openai-compatible");
    expect(() => filterModel.parse({ briefing: 3 })).toThrow(
      expect.objectContaining({
        problems: [
          { option: "model", message: 'option "model" is required' },
          { option: "briefing", message: 'option "briefing" must be an object' },
        ],
      }),
    );
  });

  it("chunker: plain chunking without a segmenter", async () => {
    const text = "one two three. ".repeat(80);
    const chunker = (await build("chunker", "built-in", { chunkSize: 100, overlap: 0 }, {})) as {
      chunk(t: string, m: Record<string, string>): unknown;
    };
    expect(await chunker.chunk(text, {})).toEqual(new Chunker(100, 0).chunk(text, {}));
    expect(() =>
      createDefaultRegistry().get("chunker", "built-in").parse({ chunkSize: 1, tokenLimit: 1 }),
    ).toThrow(/tokenLimit/);
  });

  it("chunker: uses chunkSegmented when ctx.segmenter is set", async () => {
    const segment = mock((text: string) => text.replaceAll("b", " b"));
    const segmenter: Segmenter = { segment, segmentsLanguage: () => true };
    for (const options of [{ tokenLimit: 200 }, {}]) {
      segment.mockClear();
      const chunker = (await build("chunker", "built-in", options, { segmenter })) as {
        chunk(t: string, m: Record<string, string>): Promise<unknown[]>;
      };
      expect((await chunker.chunk("ab".repeat(600), { language: "th" })).length).toBeGreaterThan(1);
      expect(segment).toHaveBeenCalled();
    }
    await expect(build("chunker", "built-in", { chunkSize: 200 }, { segmenter })).rejects.toThrow(
      /tokenLimit/,
    );
  });

  it("test_eld_definition", async () => {
    const setSubset = mock((languages: string[]) => ({ ...languages }));
    const eld: EldLike = {
      detect: () => ({ language: "th", isReliable: () => true }),
      setLanguageSubset: setSubset,
      newInstance: () => eld,
    };
    const registry = new ProviderRegistry();
    registry.register("languageDetector", "eld", eldDefinition(eld));
    const definition = registry.get("languageDetector", "eld");
    for (const options of [{}, { languages: [] }, { languages: "th" }, { eld: 1 }]) {
      expect(() => definition.parse(options)).toThrow();
    }
    const detector = await definition.create(definition.parse({ languages: ["th"] }), {});
    expect(await detector.detect("x", { tenantId: "t" })).toBe("th");
    expect(setSubset).toHaveBeenCalledWith(["th"]);
  });
});

describe("tei reranker options", () => {
  it("accepts a positive integer batchSize", () => {
    const tei = createDefaultRegistry().get("reranker", "tei");
    expect(tei.parse({ batchSize: 64 })).toEqual({ batchSize: 64 });
    for (const batchSize of [0, 1.5, "32"]) {
      expect(() => tei.parse({ batchSize })).toThrow(/batchSize/);
    }
  });
});

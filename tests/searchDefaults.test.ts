import { describe, expect, it, mock } from "bun:test";
import type { RagDatabase } from "../src/interfaces.js";
import { RagPipeline } from "../src/RagPipeline.js";
import { mergeSearchOptions } from "../src/searchDefaults.js";
import type { HybridSearchParams, RagSearchOptions } from "../src/types.js";

describe("mergeSearchOptions", () => {
  it("test_without_defaults_same_object", () => {
    const call: RagSearchOptions = { topK: undefined, language: "en" };
    expect(mergeSearchOptions(undefined, call)).toBe(call);
  });

  it("ignores undefined call options", () => {
    expect(mergeSearchOptions({ topK: 8 }, { topK: undefined })).toStrictEqual({ topK: 8 });
  });

  it("call languages removes stored language and fallback options", () => {
    const defaults: Partial<RagSearchOptions> = {
      language: "auto",
      fallbackLanguages: ["en"],
      minMatch: { vector: 0.4 },
      fallbackMinMatch: { vector: 0.2 },
      languages: ["th"],
      topK: 8,
    };
    const call: RagSearchOptions = { languages: ["ar"] };
    expect(mergeSearchOptions(defaults, call)).toStrictEqual({ topK: 8, languages: ["ar"] });
    expect(call).toStrictEqual({ languages: ["ar"] });
    expect(Object.keys(defaults)).toHaveLength(6);
  });

  it("call fallbackLanguages removes stored languages", () => {
    expect(
      mergeSearchOptions({ languages: ["ar"], topK: 8 }, { fallbackLanguages: ["en"] }),
    ).toStrictEqual({ topK: 8, fallbackLanguages: ["en"] });
  });

  it("undefined call languages keeps stored options", () => {
    expect(mergeSearchOptions({ language: "en" }, { languages: undefined })).toStrictEqual({
      language: "en",
    });
  });
});

describe("RagPipeline searchDefaults", () => {
  let last: HybridSearchParams | undefined;
  const db: RagDatabase = {
    hybridSearch: mock(async (params: HybridSearchParams) => {
      last = params;
      return { vectorRows: [], keywordRows: [], ftsRows: [] };
    }),
    insertChunks: mock(async () => {}),
    deleteBySource: mock(async () => {}),
    replaceSource: mock(async () => {}),
  };
  const embedder = {
    embedQuery: mock(async () => [0.1]),
    embedDocuments: mock(async () => []),
  };

  it("applies stored defaults, lets the call win, and ignores later mutation", async () => {
    const searchDefaults: Partial<RagSearchOptions> = {
      language: "en",
      vectorMinScore: 0.2,
      sourceTypes: ["faq"],
    };
    const pipeline = new RagPipeline({ tenantId: "t", db, embedder, searchDefaults });
    searchDefaults.vectorMinScore = 0.9;
    searchDefaults.sourceTypes?.push("product");

    await pipeline.search("refund", { vectorMinScore: undefined });
    expect(last?.vectorMinScore).toBe(0.2);
    expect(last?.sourceTypes).toEqual(["faq"]);
    expect(last?.language).toBe("en");

    await pipeline.search("refund", { vectorMinScore: 0.5 });
    expect(last?.vectorMinScore).toBe(0.5);
  });

  it("requires a language again when call languages has two entries", async () => {
    const pipeline = new RagPipeline({
      tenantId: "t",
      db,
      embedder,
      searchDefaults: { language: "en" },
    });
    await expect(pipeline.search("refund", { languages: ["ar", "th"] })).rejects.toThrow(
      "explicit query language",
    );
  });
});

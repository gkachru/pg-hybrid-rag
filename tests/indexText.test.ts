import { beforeEach, describe, expect, it, mock } from "bun:test";
import { Chunker } from "../src/Chunker.js";
import type { RagDatabase, TextChunker } from "../src/interfaces.js";
import { RagIndexer } from "../src/RagIndexer.js";

let inserted: Array<Record<string, unknown>> = [];
const deleteBySource = mock(async () => {});
const db: RagDatabase = {
  hybridSearch: mock(async () => ({ vectorRows: [], keywordRows: [], ftsRows: [] })),
  insertChunks: mock(async () => {}),
  deleteBySource,
  replaceSource: mock(async (_t, _st, _id, chunks) => {
    inserted = chunks as unknown as Array<Record<string, unknown>>;
  }),
};
const embedder = {
  embedQuery: mock(async () => [0.1]),
  embedDocuments: mock(async (texts: string[]) => texts.map(() => [0.1])),
};
const make = (chunker?: TextChunker) => new RagIndexer({ tenantId: "t", db, embedder, chunker });

describe("RagIndexer.indexText", () => {
  beforeEach(() => {
    inserted = [];
    deleteBySource.mockClear();
    embedder.embedDocuments.mockClear();
  });

  it("chunks and indexes text", async () => {
    expect(await make(new Chunker()).indexText("faq", "1", "Hello", { language: "en" })).toBe(1);
    expect(inserted[0].content).toBe("Hello");
  });

  it("test_no_chunker_throws", async () => {
    await expect(make().indexText("faq", "1", "Hello", { language: "en" })).rejects.toThrow(
      "chunker",
    );
    expect(deleteBySource).not.toHaveBeenCalled();
  });

  it("test_blank_language_throws", async () => {
    await expect(
      make(new Chunker()).indexText("faq", "1", "Hello", { language: "  " }),
    ).rejects.toThrow("language");
    expect(embedder.embedDocuments).not.toHaveBeenCalled();
  });

  it("test_async_chunker", async () => {
    const chunker: TextChunker = {
      chunk: async (text) => [{ content: text, index: 0, metadata: {} }],
    };
    expect(await make(chunker).indexText("faq", "1", "Bonjour", { language: "fr" })).toBe(1);
    // The chunker dropped the metadata: the row still gets the requested language.
    expect(inserted[0].language).toBe("fr");
  });

  it("test_language_in_metadata", async () => {
    await make(new Chunker()).indexText("faq", "1", "Hola", {
      language: "es",
      metadata: { language: "en", brand: "x" },
      attributes: [{ key: "color", type: "string", value: "red" }],
    });
    expect(inserted[0].language).toBe("es");
    expect(JSON.parse(inserted[0].metadata as string)).toEqual({ language: "es", brand: "x" });
    expect(inserted[0].attributes as string).toContain("color");
  });

  it("test_empty_text_deletes_source", async () => {
    expect(await make(new Chunker()).indexText("faq", "1", "  ", { language: "en" })).toBe(0);
    expect(deleteBySource).toHaveBeenCalledWith("t", "faq", "1");
  });
});

import { describe, expect, it } from "bun:test";
import { buildFilters, toRankedCandidate } from "../src/adapters/sqlHelpers.js";
import { assertValidFilter } from "../src/metadata/filterSchema.js";

describe("buildFilters", () => {
  it("returns empty clause + params when no filters are set", () => {
    const f = buildFilters({}, 5);
    expect(f.clause).toBe("");
    expect(f.params).toEqual([]);
  });

  it("builds a source_type clause at the start index", () => {
    const f = buildFilters({ sourceTypes: ["product", "faq"] }, 5);
    expect(f.clause).toContain("source_type = ANY(string_to_array($5::text, ','))");
    expect(f.params).toEqual(["product,faq"]);
  });

  it("assigns sequential placeholders for all three filters in order", () => {
    const f = buildFilters(
      { sourceTypes: ["product"], sourceIds: ["a"], languages: ["en", "hi"] },
      5,
    );
    expect(f.clause).toContain("source_type = ANY(string_to_array($5::text, ','))");
    expect(f.clause).toContain("source_id::text = ANY(string_to_array($6::text, ','))");
    expect(f.clause).toContain("language = ANY(string_to_array($7::text, ','))");
    expect(f.params).toEqual(["product", "a", "en,hi"]);
  });

  it("skips empty filter arrays", () => {
    const f = buildFilters({ sourceTypes: [], languages: ["en"] }, 5);
    expect(f.clause).not.toContain("source_type");
    expect(f.clause).toContain("language = ANY(string_to_array($5::text, ','))");
    expect(f.params).toEqual(["en"]);
  });

  it("rejects a sourceType containing a comma with a clear error", () => {
    expect(() => buildFilters({ sourceTypes: ["a,b"] }, 5)).toThrow(/sourceTypes.*comma/i);
  });

  it("rejects a sourceId containing a comma with a clear error", () => {
    expect(() => buildFilters({ sourceIds: ["a,b"] }, 5)).toThrow(/sourceIds.*comma/i);
  });

  it("rejects a language containing a comma with a clear error", () => {
    expect(() => buildFilters({ languages: ["en,hi"] }, 5)).toThrow(/languages.*comma/i);
  });
});

describe("toRankedCandidate", () => {
  it("maps chunk_index to chunkIndex", () => {
    const c = toRankedCandidate({
      id: "x",
      content: "c",
      source_type: "faq",
      source_id: "u",
      metadata: "{}",
      chunk_index: "2",
      score: 0.5,
    });
    expect(c.chunkIndex).toBe("2");
  });

  it("test_no_chunk_column", () => {
    const c = toRankedCandidate({ id: "x", content: "c", source_type: "faq", source_id: "u" });
    expect("chunkIndex" in c).toBe(false);
  });

  it("maps a row, defaulting null metadata to '{}'", () => {
    expect(
      toRankedCandidate({
        id: "chunk-1",
        content: "c",
        source_type: "faq",
        source_id: null,
        metadata: null,
      }),
    ).toEqual({
      id: "chunk-1",
      content: "c",
      sourceType: "faq",
      sourceId: null,
      metadata: "{}",
      attributes: "[]",
    });
  });

  it("preserves existing metadata", () => {
    expect(
      toRankedCandidate({
        id: "chunk-2",
        content: "c",
        source_type: "faq",
        source_id: "1",
        metadata: '{"a":"b"}',
      }),
    ).toEqual({
      id: "chunk-2",
      content: "c",
      sourceType: "faq",
      sourceId: "1",
      metadata: '{"a":"b"}',
      attributes: "[]",
    });
  });

  it("maps a numeric score when the row has one", () => {
    const c = toRankedCandidate({
      id: "chunk-3",
      content: "c",
      source_type: "faq",
      source_id: "1",
      metadata: "{}",
      score: "0.42", // pg float may arrive as a string
    });
    expect(c.score).toBe(0.42);
  });

  it("omits score when the row has none", () => {
    const c = toRankedCandidate({
      id: "chunk-4",
      content: "c",
      source_type: "faq",
      source_id: "1",
      metadata: "{}",
    });
    expect("score" in c).toBe(false);
  });
});

describe("buildFilters attributeFilter", () => {
  const f = assertValidFilter({ key: "region", op: "equals", value: "eu" });

  it("appends the attribute clause after the languages clause, continuing numbering", () => {
    const built = buildFilters({ languages: ["en"], attributeFilter: f }, 5);
    expect(built.clause).toContain("language = ANY(string_to_array($5::text, ','))");
    expect(built.clause).toContain("attributes @> $6::text::jsonb");
    expect(built.clause.indexOf("language =")).toBeLessThan(built.clause.indexOf("attributes @>"));
    expect(built.params).toEqual(["en", '[{"k":"region","t":"string","l":"eu"}]']);
  });

  it("starts the attribute clause at startIdx when no other filters are set", () => {
    const built = buildFilters({ attributeFilter: f }, 4);
    expect(built.clause).toContain("attributes @> $4::text::jsonb");
    expect(built.params).toHaveLength(1);
  });
});

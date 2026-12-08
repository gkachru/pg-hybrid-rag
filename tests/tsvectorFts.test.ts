import { describe, expect, it } from "bun:test";
import { TsvectorFts } from "../src/adapters/fts/TsvectorFts.js";
import type { SqlClient } from "../src/interfaces.js";
import { assertValidFilter } from "../src/metadata/filterSchema.js";
import type { SynonymLookup } from "../src/types.js";

function makeLookup(
  entries: Array<{ lang: string; term: string; expansions: string[] }>,
): SynonymLookup {
  const lookup: SynonymLookup = new Map();
  for (const { lang, term, expansions } of entries) {
    if (!lookup.has(lang)) lookup.set(lang, new Map());
    lookup.get(lang)?.set(term, expansions);
  }
  return lookup;
}

function capturingClient(rows: Record<string, unknown>[] = []) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client: SqlClient = {
    query: async <T>(sql: string, params: unknown[]): Promise<T[]> => {
      calls.push({ sql, params });
      return rows as T[];
    },
  };
  return { client, calls };
}

const base = { tenantId: "t1", language: "en", candidateLimit: 10 };

describe("TsvectorFts", () => {
  it("selects chunk_index in the outer query", async () => {
    const { client, calls } = capturingClient();
    await new TsvectorFts().search(client, { ...base, query: "phones", synonyms: new Map() });
    expect(calls[0].sql).toMatch(
      /SELECT id, content, source_type, source_id, chunk_index, metadata, attributes::text/,
    );
  });

  it("uses to_tsquery for multi-term / synonym queries and passes the OR-group string", async () => {
    const { client, calls } = capturingClient();
    const synonyms = makeLookup([{ lang: "en", term: "phones", expansions: ["smartphones"] }]);
    await new TsvectorFts().search(client, { ...base, query: "best phones", synonyms });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("to_tsquery(rag_fts_config($4), $2)");
    expect(calls[0].params[1]).toBe("best & (phones | smartphones)");
    expect(calls[0].params[3]).toBe("en");
  });

  it("uses to_tsquery for a phrase-only synonym query and passes the built phrase string", async () => {
    const { client, calls } = capturingClient();
    // Two-way synonym whose expansion restates the key -> buildFtsQuery collapses
    // the OR group to a single phrase term: "apple <-> watch" (no | and no &).
    const synonyms = makeLookup([{ lang: "en", term: "apple watch", expansions: ["apple watch"] }]);
    await new TsvectorFts().search(client, { ...base, query: "apple watch", synonyms });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain("to_tsquery(rag_fts_config($4), $2)");
    expect(calls[0].sql).not.toContain("plainto_tsquery");
    expect(calls[0].params[1]).toBe("apple <-> watch");
  });

  it("uses plainto_tsquery with the raw query for single-term no-synonym queries", async () => {
    const { client, calls } = capturingClient();
    await new TsvectorFts().search(client, { ...base, query: "phones", synonyms: new Map() });
    expect(calls[0].sql).toContain("plainto_tsquery(rag_fts_config($4), $2)");
    expect(calls[0].params[1]).toBe("phones");
  });

  it("appends source-type filter at $5", async () => {
    const { client, calls } = capturingClient();
    await new TsvectorFts().search(client, {
      ...base,
      query: "phones",
      synonyms: new Map(),
      sourceTypes: ["faq"],
    });
    expect(calls[0].sql).toContain("source_type = ANY(string_to_array($5::text, ','))");
    expect(calls[0].params[4]).toBe("faq");
  });

  it("maps rows to ranked candidates", async () => {
    const { client } = capturingClient([
      { id: "chunk-1", content: "c", source_type: "faq", source_id: "1", metadata: "{}" },
    ]);
    const res = await new TsvectorFts().search(client, {
      ...base,
      query: "phones",
      synonyms: new Map(),
    });
    expect(res).toEqual([
      {
        id: "chunk-1",
        content: "c",
        sourceType: "faq",
        sourceId: "1",
        metadata: "{}",
        attributes: "[]",
      },
    ]);
  });
});

describe("TsvectorFts attribute filter", () => {
  const f = assertValidFilter({ key: "region", op: "equals", value: "eu" });

  it("declares attribute-filter support", () => {
    expect(new TsvectorFts().supportsAttributeFilters).toBe(true);
  });

  it("applies the filter after the base params", async () => {
    const { client, calls } = capturingClient();
    await new TsvectorFts().search(client, {
      ...base,
      query: "phones",
      synonyms: new Map(),
      attributeFilter: f,
    });
    expect(calls[0].sql).toContain("attributes @> $5::text::jsonb");
    expect(calls[0].params).toEqual([
      "t1",
      "phones",
      10,
      "en",
      '[{"k":"region","t":"string","l":"eu"}]',
    ]);
  });
});

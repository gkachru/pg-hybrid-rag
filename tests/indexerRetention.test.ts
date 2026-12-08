import { describe, expect, it } from "bun:test";
import { CapabilityUnsupportedError } from "../src/errors.js";
import type { RagDatabase } from "../src/interfaces.js";
import { RagIndexer } from "../src/RagIndexer.js";
import type { DeleteOlderThanParams } from "../src/types.js";

function setup(withDelete = true) {
  const seen: DeleteOlderThanParams[] = [];
  const db = {
    hybridSearch: async () => ({ vectorRows: [], keywordRows: [], ftsRows: [] }),
    insertChunks: async () => {},
    deleteBySource: async () => {},
    replaceSource: async () => {},
    ...(withDelete
      ? {
          deleteOlderThan: async (p: DeleteOlderThanParams) => {
            seen.push(p);
            return 7;
          },
        }
      : {}),
  } as unknown as RagDatabase;
  const indexer = new RagIndexer({
    tenantId: "t1",
    db,
    embedder: { embedQuery: async () => [0], embedDocuments: async () => [] },
  });
  return { indexer, seen };
}

const when = new Date("2026-01-01T00:00:00Z");

describe("RagIndexer.deleteOlderThan", () => {
  it("test_default_batch_5000: delegates with tenant and default batch size", async () => {
    const { indexer, seen } = setup();
    expect(await indexer.deleteOlderThan(["news"], when)).toBe(7);
    expect(seen).toEqual([
      { tenantId: "t1", sourceTypes: ["news"], olderThan: when, batchSize: 5000 },
    ]);
  });

  it("passes an explicit batch size", async () => {
    const { indexer, seen } = setup();
    await indexer.deleteOlderThan(["news"], when, { batchSize: 50000 });
    expect(seen[0]?.batchSize).toBe(50000);
  });

  it("test_validation: bad inputs throw before any db call", async () => {
    const { indexer, seen } = setup();
    await expect(indexer.deleteOlderThan([], when)).rejects.toThrow(/sourceTypes/);
    for (const batchSize of [0, 50001, 1.5]) {
      await expect(indexer.deleteOlderThan(["n"], when, { batchSize })).rejects.toThrow(
        /batchSize/,
      );
    }
    await expect(indexer.deleteOlderThan(["n"], new Date("nope"))).rejects.toThrow(/olderThan/);
    expect(seen).toHaveLength(0);
  });

  it("test_unsupported_db: fails closed", async () => {
    const { indexer } = setup(false);
    await expect(indexer.deleteOlderThan(["n"], when)).rejects.toBeInstanceOf(
      CapabilityUnsupportedError,
    );
  });
});

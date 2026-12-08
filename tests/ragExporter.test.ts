import { describe, expect, test } from "bun:test";
import { CapabilityUnsupportedError, InvalidCursorError } from "../src/errors.js";
import { decodeCursor, encodeCursor, windowKey } from "../src/exportCursor.js";
import type { RagDatabase } from "../src/interfaces.js";
import { RagExporter } from "../src/RagExporter.js";
import type { ExportRow, ExportVectorsParams } from "../src/types.js";

const before = new Date("2026-12-01T00:00:00Z");

function row(i: number): ExportRow {
  return {
    id: `00000000-0000-4000-8000-00000000000${i}`,
    sourceType: "faq",
    sourceId: `s${i}`,
    chunkIndex: "0",
    embedding: [i],
    metadata: {},
    createdAt: new Date(2026, 10, 1, 0, 0, i),
    createdAtText: `2026-11-01T00:00:0${i}.500000Z`,
  };
}

function fakeDb(all: ExportRow[]) {
  const calls: ExportVectorsParams[] = [];
  const db = {
    exportVectors: async (p: ExportVectorsParams) => {
      calls.push(p);
      return all.slice(0, p.limit);
    },
  } as unknown as RagDatabase;
  return { db, calls };
}

describe("RagExporter", () => {
  test("test_page_bounds", async () => {
    const { db } = fakeDb([]);
    const ex = new RagExporter({ tenantId: "t", db });
    for (const pageSize of [0, 10001, 1.5, -1, Number.NaN]) {
      await expect(ex.exportVectors({ createdBefore: before, pageSize })).rejects.toThrow();
    }
  });

  test("default page size 1000 fetches 1001", async () => {
    const { db, calls } = fakeDb([]);
    await new RagExporter({ tenantId: "t", db }).exportVectors({ createdBefore: before });
    expect(calls[0].limit).toBe(1001);
    expect(calls[0].tenantId).toBe("t");
  });

  test("test_limit_plus_one", async () => {
    const all = [row(1), row(2), row(3)];
    const { db, calls } = fakeDb(all);
    const ex = new RagExporter({ tenantId: "t", db });
    const p1 = await ex.exportVectors({ createdBefore: before, pageSize: 2 });
    expect(calls[0].limit).toBe(3);
    expect(p1.rows.map((r) => r.id)).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ]);
    expect("createdAtText" in p1.rows[0]).toBe(false);
    expect(p1.nextCursor).not.toBeNull();
    const c = decodeCursor(p1.nextCursor as string, windowKey({ createdBefore: before }));
    expect(c.id).toBe("00000000-0000-4000-8000-000000000002");
    expect(c.createdAt).toBe("2026-11-01T00:00:02.500000Z");

    const last = await fakeDb([row(1), row(2)]).db;
    const p2 = await new RagExporter({ tenantId: "t", db: last }).exportVectors({
      createdBefore: before,
      pageSize: 2,
    });
    expect(p2.rows).toHaveLength(2);
    expect(p2.nextCursor).toBeNull();
  });

  test("cursor passes keyset to db", async () => {
    const { db, calls } = fakeDb([]);
    const token = encodeCursor({
      createdAt: "2026-11-01T00:00:02.500000Z",
      id: "00000000-0000-4000-8000-000000000002",
      window: windowKey({ createdBefore: before, sourceTypes: ["faq"] }),
    });
    await new RagExporter({ tenantId: "t", db }).exportVectors({
      createdBefore: before,
      sourceTypes: ["faq"],
      cursor: token,
    });
    expect(calls[0].after).toEqual({
      createdAt: "2026-11-01T00:00:02.500000Z",
      id: "00000000-0000-4000-8000-000000000002",
    });
  });

  test("test_window_mismatch", async () => {
    const { db } = fakeDb([]);
    const token = encodeCursor({
      createdAt: "x",
      id: "y",
      window: windowKey({ createdBefore: before }),
    });
    await expect(
      new RagExporter({ tenantId: "t", db }).exportVectors({
        createdBefore: before,
        sourceTypes: ["other"],
        cursor: token,
      }),
    ).rejects.toThrow(InvalidCursorError);
  });

  test("test_createdBefore_required", async () => {
    const { db } = fakeDb([]);
    const ex = new RagExporter({ tenantId: "t", db });
    await expect(ex.exportVectors({} as unknown as { createdBefore: Date })).rejects.toThrow();
    await expect(ex.exportVectors({ createdBefore: new Date("nope") })).rejects.toThrow();
  });

  test("test_after_ge_before_throws", async () => {
    const { db } = fakeDb([]);
    const ex = new RagExporter({ tenantId: "t", db });
    await expect(
      ex.exportVectors({ createdBefore: before, createdAfter: before }),
    ).rejects.toThrow();
    await expect(
      ex.exportVectors({ createdBefore: before, createdAfter: new Date("2027-01-01T00:00:00Z") }),
    ).rejects.toThrow();
  });

  test("fails closed without exportVectors", async () => {
    const ex = new RagExporter({ tenantId: "t", db: {} as unknown as RagDatabase });
    await expect(ex.exportVectors({ createdBefore: before })).rejects.toThrow(
      CapabilityUnsupportedError,
    );
  });
});

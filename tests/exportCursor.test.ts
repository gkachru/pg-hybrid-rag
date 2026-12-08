import { describe, expect, test } from "bun:test";
import { InvalidCursorError } from "../src/errors.js";
import { decodeCursor, encodeCursor, windowKey } from "../src/exportCursor.js";

const before = new Date("2026-12-01T00:00:00Z");
const b64 = (s: string) => Buffer.from(s).toString("base64url");

describe("windowKey", () => {
  test("minimal", () => {
    expect(windowKey({ createdBefore: before })).toBe("|2026-12-01T00:00:00.000Z|");
  });
  test("test_sorted_types", () => {
    const a = windowKey({ createdBefore: before, sourceTypes: ["b", "a"] });
    const b = windowKey({ createdBefore: before, sourceTypes: ["a", "b"] });
    expect(a).toBe(b);
    expect(a).toBe("|2026-12-01T00:00:00.000Z|a,b");
  });
  test("createdAfter included", () => {
    expect(
      windowKey({ createdAfter: new Date("2026-11-01T00:00:00Z"), createdBefore: before }),
    ).toBe("2026-11-01T00:00:00.000Z|2026-12-01T00:00:00.000Z|");
  });
});

describe("cursor", () => {
  const c = { createdAt: "2026-11-30 10:00:00.123456+00", id: "u1", window: "w" };
  test("round trip", () => {
    expect(decodeCursor(encodeCursor(c), "w")).toEqual(c);
  });
  test("test_window_mismatch", () => {
    expect(() => decodeCursor(encodeCursor(c), "other")).toThrow(InvalidCursorError);
  });
  test("test_garbage", () => {
    const bad = [
      "",
      "abc",
      b64("[]"),
      b64("null"),
      b64('{"v":2,"c":"x","i":"y","w":"w"}'),
      b64('{"v":1,"c":1,"i":"y","w":"w"}'),
    ];
    for (const t of bad) {
      expect(() => decodeCursor(t, "w")).toThrow(InvalidCursorError);
    }
  });
});

import { describe, expect, it } from "bun:test";
import { type OptionSpec, OptionsError, parseOptions } from "../src/config/parseOptions.js";

const spec: Record<string, OptionSpec> = {
  tokenLimit: { type: "integer", min: 1, required: true },
};

describe("parseOptions", () => {
  it("returns valid options", () => {
    expect(parseOptions({ tokenLimit: 512 }, spec)).toEqual({ tokenLimit: 512 });
  });

  it("rejects unknown options and lists the allowed ones", () => {
    expect(() => parseOptions({ tokenLimt: 512 }, { tokenLimit: { type: "integer" } })).toThrow(
      'unknown option "tokenLimt"; allowed: tokenLimit',
    );
  });

  it("test_proto_key_rejected", () => {
    const raw = JSON.parse('{"__proto__": {"a": 1}}') as Record<string, unknown>;
    expect(() => parseOptions(raw, { a: { type: "integer" } })).toThrow(
      'unknown option "__proto__"',
    );
    expect(() => parseOptions({ constructor: 1 }, {})).toThrow('unknown option "constructor"');
  });

  it("test_connection_hint", () => {
    for (const key of ["apiKey", "baseUrl", "replicaUrls"]) {
      expect(() => parseOptions({ [key]: "x" }, {})).toThrow("connection");
    }
  });

  it("test_rejects_nan_infinity", () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => parseOptions({ n: v }, { n: { type: "number" } })).toThrow('"n"');
      expect(() => parseOptions({ n: v }, { n: { type: "integer" } })).toThrow('"n"');
    }
  });

  it("test_empty_string_needs_allowEmpty", () => {
    expect(() => parseOptions({ s: "" }, { s: { type: "string" } })).toThrow('"s"');
    expect(parseOptions({ s: "" }, { s: { type: "string", allowEmpty: true } })).toEqual({ s: "" });
    expect(() => parseOptions({ s: [""] }, { s: { type: "string[]" } })).toThrow('"s"');
  });

  it("checks required, types, range and values", () => {
    expect(() => parseOptions({}, spec)).toThrow('"tokenLimit" is required');
    expect(() => parseOptions({ tokenLimit: undefined }, spec)).toThrow("required");
    expect(() => parseOptions({ tokenLimit: 1.5 }, spec)).toThrow("integer");
    expect(() => parseOptions({ tokenLimit: "1" }, spec)).toThrow("integer");
    expect(() => parseOptions({ tokenLimit: 0 }, spec)).toThrow(">= 1");
    expect(() => parseOptions({ n: 3 }, { n: { type: "number", max: 2 } })).toThrow("<= 2");
    expect(() => parseOptions({ b: 1 }, { b: { type: "boolean" } })).toThrow("boolean");
    expect(() => parseOptions({ l: ["a", 1] }, { l: { type: "string[]" } })).toThrow("string[]");
    const values = ["a", "b"] as const;
    expect(() => parseOptions({ s: "c" }, { s: { type: "string", values } })).toThrow("a, b");
    expect(() => parseOptions({ l: ["c"] }, { l: { type: "string[]", values } })).toThrow("a, b");
    expect(
      parseOptions(
        { b: false, l: ["a"] },
        { b: { type: "boolean" }, l: { type: "string[]", values }, o: { type: "string" } },
      ),
    ).toEqual({ b: false, l: ["a"] });
  });

  it("collects every bad option, with the first as the message", () => {
    const error = (() => {
      try {
        parseOptions(
          { apiKey: "secret", size: -1 },
          { size: { type: "integer", min: 1 }, model: { type: "string", required: true } },
        );
      } catch (err) {
        return err as OptionsError;
      }
    })();
    expect(error).toBeInstanceOf(OptionsError);
    expect(error?.problems.map((p) => p.option)).toEqual(["apiKey", "size", "model"]);
    expect(error?.message).toBe(error?.problems[0]?.message as string);
    expect(JSON.stringify(error?.problems)).not.toContain("secret");
  });
});

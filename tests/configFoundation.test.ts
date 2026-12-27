import { describe, expect, it } from "bun:test";
import { assertIdentifier } from "../src/adapters/tableName.js";
import {
  ConfigNotFoundError,
  ConfigValidationError,
  StoreError,
  UnknownProviderError,
} from "../src/errors.js";

describe("assertIdentifier", () => {
  it("test_identifier_rejects: rejects quotes, uppercase, leading digits, empty and 64-char names", () => {
    expect(assertIdentifier("rag_documents_bge_m3")).toBe("rag_documents_bge_m3");
    expect(() => assertIdentifier('a"b')).toThrow();
    expect(() => assertIdentifier("A")).toThrow();
    expect(() => assertIdentifier("1a")).toThrow();
    expect(() => assertIdentifier("")).toThrow();
    expect(() => assertIdentifier("a".repeat(64))).toThrow();
    expect(assertIdentifier("a".repeat(63))).toBe("a".repeat(63));
  });
});

describe("errors", () => {
  it("test_error_names: each error's .name equals its class name", () => {
    expect(new ConfigValidationError([]).name).toBe("ConfigValidationError");
    expect(new UnknownProviderError("reranker", "x", []).name).toBe("UnknownProviderError");
    expect(new StoreError("x", "is still loading").name).toBe("StoreError");
    expect(new ConfigNotFoundError("t", "n").name).toBe("ConfigNotFoundError");
  });

  it("test_unknown_provider_message: lists registered types", () => {
    expect(new UnknownProviderError("reranker", "x", ["tei"]).message).toBe(
      'No reranker named "x" is registered. Registered: tei',
    );
    expect(new UnknownProviderError("reranker", "x", []).message).toBe(
      'No reranker named "x" is registered. Registered: none',
    );
  });

  it("builds the remaining messages from the contract", () => {
    const err = new ConfigValidationError([
      { path: "search.defaults.vectorMinScore", message: "is required" },
      { path: "index.chunker.type", message: "must be a string" },
    ]);
    expect(err.message).toBe(
      "Invalid pipeline config: search.defaults.vectorMinScore: is required; index.chunker.type: must be a string",
    );
    expect(err.issues).toHaveLength(2);
    expect(new StoreError("x", "is still loading").message).toBe('Store "x": is still loading');
    expect(new StoreError("x", "is still loading").store).toBe("x");
    expect(new ConfigNotFoundError("t1", "help-center").message).toBe(
      'No active config "help-center" for tenant t1',
    );
    expect(new ConfigNotFoundError("t1", "help-center", 3).message).toBe(
      'No version 3 of config "help-center" for tenant t1',
    );
  });
});

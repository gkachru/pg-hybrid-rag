import { describe, expect, test } from "bun:test";
import {
  CapabilityUnsupportedError,
  InvalidCursorError,
  RagExporter,
  type RagExporterConfig,
  ReferenceNotFoundError,
} from "../src/index.js";

describe("barrel exports", () => {
  test("test_rag_exporter_exported_from_barrel", () => {
    expect(typeof RagExporter).toBe("function");
    const check: RagExporterConfig | undefined = undefined;
    expect(check).toBeUndefined();
  });
});

describe("knowledge agents errors", () => {
  test("test_error_names", () => {
    expect(new ReferenceNotFoundError("faq", "u1").name).toBe("ReferenceNotFoundError");
    expect(new ReferenceNotFoundError("faq", "u1", "2").message).toContain("faq/u1#2");
    expect(new InvalidCursorError("bad").name).toBe("InvalidCursorError");
    expect(new CapabilityUnsupportedError("x").name).toBe("CapabilityUnsupportedError");
  });

  test("test_capability_message", () => {
    expect(new CapabilityUnsupportedError("vectorSearch").message).toBe(
      "RagDatabase does not support vectorSearch",
    );
  });
});

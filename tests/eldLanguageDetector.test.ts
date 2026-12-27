import { describe, expect, it } from "bun:test";
import { EldLanguageDetector, type EldLike } from "../src/adapters/EldLanguageDetector.js";

/** Stand-in for eld 2.1: a fixed answer, and a subset kept per instance. */
function fakeEld(language: string, reliable: boolean): EldLike & { subset: string[] | null } {
  return {
    subset: null,
    detect: () => ({ language, isReliable: () => reliable }),
    setLanguageSubset(languages) {
      this.subset = languages;
      return Object.fromEntries(languages.filter((l) => l.length === 2).map((l, i) => [i, l]));
    },
    newInstance: () => fakeEld(language, reliable),
  };
}

describe("EldLanguageDetector", () => {
  it("returns reliable results and null otherwise", () => {
    const detect = (language: string, reliable: boolean) =>
      new EldLanguageDetector({ eld: fakeEld(language, reliable), languages: ["en"] }).detect("x");
    expect(detect("en", true)).toBe("en");
    expect(detect("en", false)).toBeNull();
    expect(detect("", true)).toBeNull();
  });

  it("leaves the caller's instance untouched", () => {
    const eld = fakeEld("en", true);
    new EldLanguageDetector({ eld, languages: ["en", "ar"] });
    expect(eld.subset).toBeNull();
  });

  it("rejects an empty list and codes eld does not support", () => {
    const eld = fakeEld("en", true);
    expect(() => new EldLanguageDetector({ eld, languages: [] })).toThrow(/must not be empty/);
    expect(() => new EldLanguageDetector({ eld, languages: ["en", "ar-SA"] })).toThrow(/ar-SA/);
  });
});

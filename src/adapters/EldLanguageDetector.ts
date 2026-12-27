import type { LanguageDetector } from "../interfaces.js";

/** The part of an `eld` instance the adapter uses (npm package `eld`, 2.1.0 or later). */
export interface EldLike {
  detect(text: string): { language: string; isReliable(): boolean };
  /** Returns the accepted codes; codes `eld` does not know are left out. */
  setLanguageSubset(languages: string[]): Record<number, string>;
  newInstance(): EldLike;
}

export interface EldLanguageDetectorConfig {
  /** `eld` from a preloaded entry point, e.g. `import { eld } from "eld/large"`. */
  eld: EldLike;
  /**
   * Languages users are expected to write in (ISO 639-1). Detection is limited to these, which
   * matters for short queries: unrestricted, close languages are easily confused.
   */
  languages: string[];
}

/**
 * Language detector backed by the `eld` package, which the caller installs and passes in.
 * Returns null when `eld` reports the result as unreliable. Text in a non-native script, such as
 * romanized Hindi or Arabic, is misdetected, often as reliable.
 */
export class EldLanguageDetector implements LanguageDetector {
  private readonly eld: EldLike;

  constructor(config: EldLanguageDetectorConfig) {
    if (config.languages.length === 0) {
      throw new Error("EldLanguageDetector: languages must not be empty");
    }
    // A separate instance, so the subset does not affect other users of the shared `eld`.
    this.eld = config.eld.newInstance();
    const accepted = new Set(Object.values(this.eld.setLanguageSubset(config.languages)));
    const unknown = config.languages.filter((l) => !accepted.has(l));
    if (unknown.length > 0) {
      throw new Error(`EldLanguageDetector: languages not supported by eld: ${unknown.join(", ")}`);
    }
  }

  detect(query: string): string | null {
    const result = this.eld.detect(query);
    return result.language && result.isReliable() ? result.language : null;
  }
}

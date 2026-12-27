import type { RagSearchOptions } from "./types.js";

/** Stored options a per-call `languages` filter replaces as a whole. */
const LANGUAGE_KEYS = [
  "language",
  "languages",
  "fallbackLanguages",
  "minMatch",
  "fallbackMinMatch",
] as const;

function withoutUndefined(options: Partial<RagSearchOptions>): Partial<RagSearchOptions> {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
}

/** Copies arrays and plain objects; class instances and functions (e.g. `normalizer`) are kept. */
function copyValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copyValue);
  if (value === null || typeof value !== "object") return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyValue(v)]));
}

export function copySearchDefaults(
  defaults: Partial<RagSearchOptions> | undefined,
): Partial<RagSearchOptions> | undefined {
  return copyValue(defaults) as Partial<RagSearchOptions> | undefined;
}

/**
 * Lays one call's options over a pipeline's stored defaults. Without defaults the call is returned
 * as is. With them, `undefined` call options are ignored; a call `languages` drops the stored
 * language and fallback options, and a call `fallbackLanguages` drops the stored `languages`.
 */
export function mergeSearchOptions(
  defaults: Partial<RagSearchOptions> | undefined,
  call: RagSearchOptions,
): RagSearchOptions {
  if (!defaults) return call;
  const stored = withoutUndefined(defaults);
  const given = withoutUndefined(call);
  if (given.languages) {
    for (const key of LANGUAGE_KEYS) delete stored[key];
  }
  if (given.fallbackLanguages) delete stored.languages;
  return { ...stored, ...given };
}

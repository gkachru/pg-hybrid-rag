import { OptionsError } from "./parseOptions.js";
import type { ProviderRegistry } from "./registry.js";
import type { ProviderKind } from "./types.js";

export interface RefProblem {
  path: string;
  message: string;
}

/** A plain name: it reaches the app's connection source, which may build a path or key from it. */
const CONNECTION_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const REF_KEYS = ["type", "connection", "options"];

export function isConnectionName(value: unknown): value is string {
  return typeof value === "string" && CONNECTION_NAME.test(value);
}

/** JSON objects only: arrays and class instances are not accepted. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** The problems behind an error thrown by a definition's `parse` or `check`. */
export function optionProblems(err: unknown): RefProblem[] {
  if (err instanceof OptionsError) {
    return err.problems.map(({ option, message }) => ({ path: `options.${option}`, message }));
  }
  return [{ path: "options", message: err instanceof Error ? err.message : String(err) }];
}

/**
 * Every rule for one provider ref read from JSON, without building the provider. Paths are
 * relative to the ref; "" is the ref itself.
 */
export function checkProviderRef(
  registry: ProviderRegistry,
  kind: ProviderKind,
  ref: unknown,
): RefProblem[] {
  if (!isPlainObject(ref)) return [{ path: "", message: "must be an object" }];
  const problems: RefProblem[] = [];
  const report = (path: string, message: string) => problems.push({ path, message });

  for (const key of Object.keys(ref)) {
    if (!REF_KEYS.includes(key)) report(key, "unknown key");
  }
  const { type, connection, options = {} } = ref;
  if (type === undefined) report("type", "is required");
  else if (typeof type !== "string" || type === "") report("type", "must be a non-empty string");
  if (connection !== undefined && !isConnectionName(connection)) {
    report("connection", `must be a connection name matching ${CONNECTION_NAME}`);
  }
  if (!isPlainObject(options)) report("options", "must be an object");
  if (typeof type !== "string" || type === "") return problems;

  let definition: ReturnType<ProviderRegistry["get"]>;
  try {
    definition = registry.get(kind, type);
  } catch (err) {
    report("type", (err as Error).message);
    return problems;
  }
  if (definition.requiresConnection && connection === undefined) {
    report("connection", "is required");
  }
  if (!isPlainObject(options)) return problems;
  try {
    definition.parse(structuredClone(options));
  } catch (err) {
    problems.push(...optionProblems(err));
  }
  return problems;
}

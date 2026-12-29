/** The accepted shape of one provider option. */
export interface OptionSpec {
  type: "string" | "number" | "integer" | "boolean" | "string[]";
  required?: boolean;
  min?: number;
  max?: number;
  /** Allowed values, for `string` and each element of `string[]`. */
  values?: readonly string[];
  /** Allows "" for `string` and each element of `string[]`. */
  allowEmpty?: boolean;
}

/** Keys that belong in a named connection, never in options. */
const CONNECTION_KEYS = ["apiKey", "baseUrl", "replicaUrls"];

export interface OptionProblem {
  option: string;
  message: string;
}

/** Every bad option of one `parseOptions` call. The message is the first problem's. */
export class OptionsError extends Error {
  constructor(readonly problems: readonly OptionProblem[]) {
    super(problems[0]?.message);
    this.name = "OptionsError";
  }
}

/** Validates provider options against `spec`; throws `OptionsError` listing every bad option. */
export function parseOptions(
  raw: Record<string, unknown>,
  spec: Record<string, OptionSpec>,
): Record<string, unknown> {
  const problems: OptionProblem[] = [];
  for (const key of Object.keys(raw)) {
    if (Object.hasOwn(spec, key)) continue;
    const allowed = Object.keys(spec).join(", ") || "none";
    const message = CONNECTION_KEYS.includes(key)
      ? `option "${key}" is not allowed; set it on a connection instead`
      : `unknown option "${key}"; allowed: ${allowed}`;
    problems.push({ option: key, message });
  }

  const parsed: Record<string, unknown> = {};
  for (const [key, option] of Object.entries(spec)) {
    const value = Object.hasOwn(raw, key) ? raw[key] : undefined;
    try {
      if (value === undefined) {
        if (option.required) throw new Error(`option "${key}" is required`);
        continue;
      }
      checkValue(key, value, option);
      parsed[key] = value;
    } catch (err) {
      problems.push({ option: key, message: (err as Error).message });
    }
  }
  if (problems.length > 0) throw new OptionsError(problems);
  return parsed;
}

function checkValue(key: string, value: unknown, option: OptionSpec): void {
  const fail = (need: string): never => {
    throw new Error(`option "${key}" must be ${need}`);
  };
  const checkString = (s: string): void => {
    if (s === "" && !option.allowEmpty) fail("non-empty");
    if (option.values && !option.values.includes(s)) fail(`one of: ${option.values.join(", ")}`);
  };

  switch (option.type) {
    case "string":
      if (typeof value !== "string") fail("a string");
      checkString(value as string);
      return;
    case "string[]":
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) fail("a string[]");
      for (const s of value as string[]) checkString(s);
      return;
    case "boolean":
      if (typeof value !== "boolean") fail("a boolean");
      return;
    default: {
      const ok = option.type === "integer" ? Number.isInteger(value) : Number.isFinite(value);
      if (!ok) fail(option.type === "integer" ? "an integer" : "a finite number");
      const n = value as number;
      if (option.min !== undefined && n < option.min) fail(`>= ${option.min}`);
      if (option.max !== undefined && n > option.max) fail(`<= ${option.max}`);
    }
  }
}

import { isDeepStrictEqual } from "node:util";
import { UnknownProviderError } from "../errors.js";
import { registerBuiltIns } from "./definitions.js";
import type { ProviderDefinition, ProviderKind, ProviderRef } from "./types.js";

/** Provider definitions by kind and type name. */
export class ProviderRegistry {
  private readonly definitions = new Map<
    ProviderKind,
    Map<string, ProviderDefinition<ProviderKind>>
  >();

  register<K extends ProviderKind, O>(
    kind: K,
    type: string,
    definition: ProviderDefinition<K, O>,
  ): void {
    let types = this.definitions.get(kind);
    if (!types) {
      types = new Map();
      this.definitions.set(kind, types);
    }
    if (types.has(type)) throw new Error(`A ${kind} named "${type}" is already registered`);
    types.set(type, definition as ProviderDefinition<ProviderKind>);
  }

  get<K extends ProviderKind>(kind: K, type: string): ProviderDefinition<K> {
    const types = this.definitions.get(kind);
    const definition = types?.get(type);
    if (!definition) throw new UnknownProviderError(kind, type, [...(types?.keys() ?? [])]);
    return definition as ProviderDefinition<K>;
  }

  /**
   * The options that affect stored data and differ between two refs, or `["type"]` when the type
   * differs. A definition without `dataOptions` counts every option.
   */
  dataOptionsChanged(kind: ProviderKind, a: ProviderRef, b: ProviderRef): string[] {
    if (a.type !== b.type) return ["type"];
    const keys = this.get(kind, a.type).dataOptions ?? Object.keys({ ...a.options, ...b.options });
    return keys.filter((key) => !isDeepStrictEqual(a.options?.[key], b.options?.[key]));
  }
}

/** A registry holding the built-in providers. */
export function createDefaultRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  registerBuiltIns(registry);
  return registry;
}

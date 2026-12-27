export const DEFAULT_TABLE = "rag_documents";
export const DEFAULT_INDEX_PREFIX = "idx_rag_";

/** A documents table and the prefix of its index names. */
export interface StoreTable {
  table: string;
  indexPrefix: string;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** Returns `name` when it matches /^[a-z_][a-z0-9_]{0,62}$/, else throws Error naming the value. */
export function assertIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) {
    throw new Error(`Invalid SQL identifier: ${JSON.stringify(name)}`);
  }
  return name;
}

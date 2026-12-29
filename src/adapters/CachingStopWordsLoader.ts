import type { SqlClient, StopWordsProvider, TransactionProvider } from "../interfaces.js";
import { PromiseCache } from "../promiseCache.js";
import type { StopWordRow } from "../types.js";

const CACHE_TTL_MS = 30_000;

export interface CachingStopWordsLoaderConfig {
  txProvider: TransactionProvider;
  /** Optional custom load function. Defaults to querying rag_stop_words. */
  loadFn?: (client: SqlClient, tenantId: string) => Promise<StopWordRow[]>;
  /** Optional per-language word normalizer (e.g. normalizeForLanguage) applied at load. */
  normalizeWord?: (word: string, language: string) => string;
}

function mergeLanguages(map: Map<string, Set<string>>): Set<string> {
  const merged = new Set<string>();
  for (const words of map.values()) {
    for (const w of words) merged.add(w);
  }
  return merged;
}

/**
 * Per-tenant stop words loader with 30-second TTL cache.
 * Uses a configurable load function or defaults to querying rag_stop_words.
 */
export class CachingStopWordsLoader implements StopWordsProvider {
  private cache = new PromiseCache<Map<string, Set<string>>>(CACHE_TTL_MS);
  /** Merged sets by the loaded map they were built from, so they expire with it. */
  private merged = new WeakMap<Map<string, Set<string>>, Set<string>>();
  private txProvider: TransactionProvider;
  private loadFn: (client: SqlClient, tenantId: string) => Promise<StopWordRow[]>;
  private normalizeWord?: (word: string, language: string) => string;

  constructor(config: CachingStopWordsLoaderConfig) {
    this.txProvider = config.txProvider;
    this.loadFn =
      config.loadFn ??
      ((client, tenantId) =>
        client.query<StopWordRow>(
          `SELECT language, word FROM rag_stop_words WHERE tenant_id = $1`,
          [tenantId],
        ));
    this.normalizeWord = config.normalizeWord;
  }

  async load(tenantId: string): Promise<Map<string, Set<string>>> {
    return this.cache.get(tenantId, () => this.query(tenantId));
  }

  /** Async, so that the cache gets a real promise whatever withConnection returns or throws. */
  private async query(tenantId: string): Promise<Map<string, Set<string>>> {
    return this.txProvider.withConnection(async (client) => {
      const rows = await this.loadFn(client, tenantId);

      const map = new Map<string, Set<string>>();
      for (const row of rows) {
        if (!map.has(row.language)) map.set(row.language, new Set());
        const lowered = row.word.toLowerCase();
        const word = this.normalizeWord ? this.normalizeWord(lowered, row.language) : lowered;
        map.get(row.language)?.add(word);
      }

      return map;
    });
  }

  /** Load all stop words merged across languages into a single Set (cached). */
  async loadMerged(tenantId: string): Promise<Set<string>> {
    const map = await this.load(tenantId);
    let merged = this.merged.get(map);
    if (!merged) {
      merged = mergeLanguages(map);
      this.merged.set(map, merged);
    }
    return merged;
  }

  /**
   * Drop the tenant's cached entry. A load that is already in flight still resolves for its
   * callers, but its result is not cached, so the next load reads the database again.
   */
  invalidate(tenantId: string): void {
    this.cache.delete((key) => key === tenantId);
  }
}

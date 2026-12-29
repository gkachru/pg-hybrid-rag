import type { SqlClient, SynonymProvider, TransactionProvider } from "../interfaces.js";
import { PromiseCache } from "../promiseCache.js";
import type { SynonymLookup, SynonymRow } from "../types.js";

const CACHE_TTL_MS = 30_000;

/** Max synonyms kept per term. Rows arrive ordered, so this cap is deterministic. */
const MAX_SYNONYMS_PER_TERM = 5;

export interface CachingSynonymLoaderConfig {
  txProvider: TransactionProvider;
  /** Optional custom load function. Defaults to querying rag_synonyms. */
  loadFn?: (client: SqlClient, tenantId: string) => Promise<SynonymRow[]>;
}

/**
 * Per-tenant synonym loader with 30-second TTL cache.
 * Supports two-way synonym direction for bidirectional expansion.
 */
export class CachingSynonymLoader implements SynonymProvider {
  private cache = new PromiseCache<SynonymLookup>(CACHE_TTL_MS);
  private txProvider: TransactionProvider;
  private loadFn: (client: SqlClient, tenantId: string) => Promise<SynonymRow[]>;

  constructor(config: CachingSynonymLoaderConfig) {
    this.txProvider = config.txProvider;
    this.loadFn =
      config.loadFn ??
      ((client, tenantId) =>
        client.query<SynonymRow>(
          // ORDER BY makes the per-term cap deterministic (which synonyms survive the
          // MAX_SYNONYMS_PER_TERM cut no longer depends on arbitrary row order).
          `SELECT language, term, synonyms, direction FROM rag_synonyms WHERE tenant_id = $1 ORDER BY language, term, synonyms`,
          [tenantId],
        ));
  }

  async load(tenantId: string): Promise<SynonymLookup> {
    return this.cache.get(tenantId, () => this.query(tenantId));
  }

  /** Async, so that the cache gets a real promise whatever withConnection returns or throws. */
  private async query(tenantId: string): Promise<SynonymLookup> {
    return this.txProvider.withConnection(async (client) => {
      const rows = await this.loadFn(client, tenantId);

      const lookup: SynonymLookup = new Map();

      const addMapping = (lang: string, from: string, to: string[]) => {
        if (!lookup.has(lang)) lookup.set(lang, new Map());
        const langMap = lookup.get(lang) ?? new Map();
        lookup.set(lang, langMap);
        const existing = langMap.get(from) ?? [];
        for (const t of to) {
          if (t !== from && !existing.includes(t) && existing.length < MAX_SYNONYMS_PER_TERM) {
            existing.push(t);
          }
        }
        langMap.set(from, existing);
      };

      for (const row of rows) {
        const lang = row.language;
        const term = row.term.toLowerCase();

        // Guard the per-row JSON: a malformed value (unparseable string, non-array,
        // non-string elements) skips only this row rather than rejecting the whole
        // tenant load. Rejections aren't cached, so a throw here would make every
        // search retry the failing query.
        let rawSyns: unknown = row.synonyms;
        if (typeof rawSyns === "string") {
          try {
            rawSyns = JSON.parse(rawSyns);
          } catch {
            continue;
          }
        }
        if (!Array.isArray(rawSyns)) continue;
        const syns = rawSyns
          .filter((s): s is string => typeof s === "string")
          .map((s) => s.toLowerCase());

        // Forward: term -> synonyms
        addMapping(lang, term, syns);

        // Reverse for two-way: each synonym -> [term]
        if (row.direction === "two_way") {
          for (const syn of syns) {
            addMapping(lang, syn, [term]);
          }
        }
      }

      return lookup;
    });
  }

  /**
   * Drop the tenant's cached entry. A load that is already in flight still resolves for its
   * callers, but its result is not cached, so the next load reads the database again.
   */
  invalidate(tenantId: string): void {
    this.cache.delete((key) => key === tenantId);
  }
}

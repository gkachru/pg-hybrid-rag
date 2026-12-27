import { BM25_LANGUAGE_GROUPS, bm25LanguagePredicate } from "../adapters/fts/bm25LanguageGroups.js";
import {
  assertIdentifier,
  DEFAULT_INDEX_PREFIX,
  DEFAULT_TABLE,
  type StoreTable,
} from "../adapters/tableName.js";
import type { StoreFeatures } from "../config/types.js";
import { StoreError } from "../errors.js";

export const STORE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,29}$/;
/** The reserved name of the store that is `rag_documents` itself. */
export const DEFAULT_STORE = "default";
/** pgvector's limit for an indexed `vector` column. */
export const MAX_DIMENSIONS = 2000;
/** Layout that `buildCreateDdl` produces: the highest version in the store sync's upgrades. */
export const LAYOUT_VERSION = 1;

/**
 * Advisory lock on the set of stores: `create()` and `finalize()` hold it shared from reading the
 * features until their row is committed, and the store sync takes it exclusively to list the rows.
 */
export const STORES_LOCK = "pg-hybrid-rag:stores";

/** Advisory lock on one store: held by every write to its row or table layout. */
export function storeLockKey(name: string): string {
  return `pg-hybrid-rag:store:${name}`;
}

/** Table and index prefix of a named store. `default` is reserved for `rag_documents`. */
export function storeTable(name: string): StoreTable {
  if (!STORE_NAME_PATTERN.test(name) || name === DEFAULT_STORE) {
    throw new StoreError(
      name,
      `name must match ${STORE_NAME_PATTERN.source} and must not be "${DEFAULT_STORE}"`,
    );
  }
  return { table: `rag_documents_${name}`, indexPrefix: `rs_${name}_` };
}

/** Table and index prefix of any store, including `default`. */
export function resolveStoreTable(name: string): StoreTable {
  if (name === DEFAULT_STORE) return { table: DEFAULT_TABLE, indexPrefix: DEFAULT_INDEX_PREFIX };
  return storeTable(name);
}

/**
 * Statements that create a store's table: the `rag_documents` layout after migration 024, plus the
 * enabled features. The vector index is built later, once the table holds rows.
 */
export function buildCreateDdl(
  name: string,
  dimensions: number,
  features: StoreFeatures,
): string[] {
  const target = storeTable(name);
  if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS) {
    throw new StoreError(
      name,
      `dimensions must be an integer from 1 to ${MAX_DIMENSIONS}, got ${dimensions}`,
    );
  }
  const table = assertIdentifier(target.table);
  const index = (suffix: string, on: string) =>
    `CREATE INDEX ${assertIdentifier(target.indexPrefix + suffix)} ON ${table} ${on}`;

  return [
    `CREATE TABLE ${table} (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL,
  source_type VARCHAR(50) NOT NULL,
  source_id UUID,
  chunk_index VARCHAR(50) NOT NULL DEFAULT '0',
  content TEXT NOT NULL,
  language VARCHAR(10) NOT NULL DEFAULT 'en',
  embedding vector(${dimensions}) NOT NULL,
  metadata TEXT DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  content_tsvector tsvector,
  content_normalized TEXT,
  attributes JSONB NOT NULL DEFAULT '[]'::jsonb
)`,
    `CREATE TRIGGER ${assertIdentifier(`trg_${table}_tsvector`)}
  BEFORE INSERT OR UPDATE ON ${table}
  FOR EACH ROW EXECUTE FUNCTION rag_documents_tsvector_trigger()`,
    index("tenant", "(tenant_id)"),
    index("content_fts", "USING GIN (content_tsvector)"),
    index("content_normalized_trgm", "USING GIN (content_normalized gin_trgm_ops)"),
    index("source", "(tenant_id, source_type, source_id)"),
    index("attributes", "USING gin (attributes jsonb_path_ops)"),
    index("source_created", "(tenant_id, source_type, created_at, id)"),
    index("tenant_created", "(tenant_id, created_at, id)"),
    ...buildFeatureDdl(target, features),
  ];
}

/** Tenant isolation in the migration-022 form. Safe to run again. */
export function buildRlsDdl(table: string, force: boolean): string[] {
  assertIdentifier(table);
  const policy = assertIdentifier(`${table}_tenant_isolation`);
  return [
    `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
    `DROP POLICY IF EXISTS ${policy} ON ${table}`,
    `CREATE POLICY ${policy} ON ${table}
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)`,
    ...(force ? [`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`] : []),
  ];
}

/** Everyone may read `rag_stores`, only its owner may write it. As in migration 026. */
export function buildStoresRlsDdl(): string[] {
  return [
    "ALTER TABLE rag_stores ENABLE ROW LEVEL SECURITY",
    "DROP POLICY IF EXISTS rag_stores_read ON rag_stores",
    "CREATE POLICY rag_stores_read ON rag_stores FOR SELECT USING (true)",
  ];
}

/** RLS, CJK and BM25 statements for the enabled features, RLS first. Safe to run again. */
export function buildFeatureDdl(target: StoreTable, features: StoreFeatures): string[] {
  const table = assertIdentifier(target.table);
  const index = (suffix: string, on: string) =>
    `CREATE INDEX IF NOT EXISTS ${assertIdentifier(target.indexPrefix + suffix)} ON ${table} ${on}`;

  const statements = features.rls ? buildRlsDdl(table, features.forceRls) : [];
  if (features.cjk) {
    statements.push(index("content_bigm", "USING GIN (content gin_bigm_ops)"));
  }
  if (features.bm25) {
    const bm25 = (suffix: string, config: string, predicate: string) =>
      index(
        `bm25_${suffix}`,
        `USING bm25(content_normalized)
  WITH (text_config='${assertIdentifier(config)}') WHERE ${predicate}`,
      );
    for (const group of BM25_LANGUAGE_GROUPS) {
      const [code] = group.languages;
      statements.push(bm25(code, group.config, bm25LanguagePredicate(code)));
    }
    // A language in no group selects the catch-all predicate.
    statements.push(bm25("simple", "simple", bm25LanguagePredicate("")));
  }
  return statements;
}

/** The vector index: vchordrq when enabled, else ivfflat with `lists`. */
export function buildVectorIndexDdl(
  target: StoreTable,
  features: StoreFeatures,
  lists: number,
): string[] {
  const table = assertIdentifier(target.table);
  const method = features.vectorchord ? "vchordrq" : "ivfflat";
  const name = assertIdentifier(`${target.indexPrefix}embedding_${method}`);
  const create = `CREATE INDEX IF NOT EXISTS ${name} ON ${table} USING ${method} (embedding vector_cosine_ops)`;
  if (features.vectorchord) return [create];
  if (!Number.isInteger(lists) || lists < 1) {
    throw new Error(`lists must be a positive integer, got ${lists}`);
  }
  return [`${create}\n  WITH (lists = ${lists})`];
}

/** rows/1000 (at least 100) up to 1,000,000 rows, then sqrt(rows). */
export function listsForRows(rows: number): number {
  if (rows > 1_000_000) return Math.ceil(Math.sqrt(rows));
  return Math.max(100, Math.ceil(rows / 1000));
}

/**
 * maintenance_work_mem, in MB, that pgvector's ivfflat build checks for (ivfbuild.c, ivfkmeans.c):
 * the k-means sample, three sets of centers, and the distance bounds. An upper bound, because
 * pgvector takes a smaller sample from a small table.
 */
export function ivfflatMemoryMb(dimensions: number, lists: number): number {
  const samples = Math.max(lists * 50, 10_000);
  const vectorBytes = Math.ceil((8 + 4 * dimensions) / 8) * 8;
  const arrayHeaders = 1024;
  const bytes =
    (samples + 3 * lists) * vectorBytes +
    // Per sample: closest center, upper bound, and a lower bound for every center
    4 * samples * (2 + lists) +
    // Per center: its count and two distances, and its distance to every other center
    4 * lists * (3 + lists) +
    arrayHeaders;
  return Math.ceil(bytes / (1024 * 1024));
}

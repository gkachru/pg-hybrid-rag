import { assertIdentifier } from "../adapters/tableName.js";
import { checkProviderRef } from "../config/providerRef.js";
import type { ProviderRegistry } from "../config/registry.js";
import type { ProviderRef, StoreProviders, StoreRecord } from "../config/types.js";
import { StoreError } from "../errors.js";
import type { RagLogger, SqlClient, TransactionProvider } from "../interfaces.js";
import {
  buildCreateDdl,
  buildVectorIndexDdl,
  DEFAULT_STORE,
  ivfflatMemoryMb,
  LAYOUT_VERSION,
  listsForRows,
  MAX_DIMENSIONS,
  resolveStoreTable,
  STORES_LOCK,
  storeLockKey,
  storeTable,
} from "./storeDdl.js";
import { lockedTransaction, readFeatures, readStore } from "./storeRows.js";

export interface StoreDefinition extends StoreProviders {
  name: string;
  dimensions: number;
}
export type AdoptDefinition = Omit<StoreDefinition, "name">;

export interface StoreManagerOptions {
  /** Connects as a role that may create tables. */
  txProvider: TransactionProvider;
  registry: ProviderRegistry;
  /** Roles that get access to the store tables. */
  grantTo?: string[];
  /** False when the txProvider already opened a transaction. Default true. */
  manageTransaction?: boolean;
  logger?: RagLogger;
}

export interface FinalizeOptions {
  /** ivfflat lists. Default: from the row count. */
  lists?: number;
  /** Build the index on a table without rows. Default false. */
  allowEmpty?: boolean;
  /**
   * maintenance_work_mem for the index build, in MB. Default: what the ivfflat build needs, up to
   * 1024. Applies to this transaction only, and never lowers the server's setting.
   */
  maintenanceWorkMemMb?: number;
}

/** finalize() asks before it uses more memory than this. */
const MAX_AUTO_MEMORY_MB = 1024;
const PROVIDER_KEYS = ["embedder", "normalizer", "segmenter"] as const;
const ADOPT_KEYS = ["dimensions", ...PROVIDER_KEYS];
const CREATE_KEYS = ["name", ...ADOPT_KEYS];

/**
 * Creates and maintains stores: one documents table per embedding model.
 * Holds no state besides its options, so scripts and long-running apps can share it.
 * Every write takes a per-store advisory lock before it reads the store row.
 */
export class StoreManager {
  private readonly txProvider: TransactionProvider;
  private readonly registry: ProviderRegistry;
  private readonly grantTo: string[];
  private readonly manageTransaction: boolean;
  private readonly logger?: RagLogger;

  constructor(options: StoreManagerOptions) {
    this.txProvider = options.txProvider;
    this.registry = options.registry;
    this.grantTo = (options.grantTo ?? []).map(assertIdentifier);
    this.manageTransaction = options.manageTransaction ?? true;
    this.logger = options.logger;
  }

  /** Creates the table without its vector index. Repeating the same definition returns the store. */
  async create(def: StoreDefinition): Promise<StoreRecord> {
    const { name, dimensions } = def;
    refuseUnknownKeys(name, def, CREATE_KEYS);
    const { table } = storeTable(name);
    if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS) {
      throw new StoreError(name, `dimensions must be an integer from 1 to ${MAX_DIMENSIONS}`);
    }
    const providers = this.parseProviders(name, def);

    return this.locked(name, async (client) => {
      const existing = await readStore(client, name);
      if (existing) return this.sameDefinition(existing, dimensions, providers);

      const [found] = await client.query("SELECT to_regclass($1) IS NOT NULL AS table_exists", [
        table,
      ]);
      if (found?.table_exists === true) {
        throw new StoreError(name, `table ${table} already exists without a rag_stores row`);
      }
      // Before the features are read, so a concurrent ragMigrate cannot miss this store
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [STORES_LOCK]);
      const features = await readFeatures(client);
      await run(client, buildCreateDdl(name, dimensions, features));
      return this.register(client, {
        name,
        tableName: table,
        dimensions,
        providers,
        status: "loading",
        schemaVersion: LAYOUT_VERSION,
      });
    });
  }

  /** Registers the existing `rag_documents` table as the ready `default` store. */
  async adopt(def: AdoptDefinition): Promise<StoreRecord> {
    const { dimensions } = def;
    refuseUnknownKeys(DEFAULT_STORE, def, ADOPT_KEYS);
    const providers = this.parseProviders(DEFAULT_STORE, def);
    const { table } = resolveStoreTable(DEFAULT_STORE);

    return this.locked(DEFAULT_STORE, async (client) => {
      const existing = await readStore(client, DEFAULT_STORE);
      if (existing) return this.sameDefinition(existing, dimensions, providers);

      // pgvector keeps the vector size in atttypmod
      const [column] = await client.query(
        "SELECT atttypmod FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'embedding' AND NOT attisdropped",
        [table],
      );
      if (!column) {
        throw new StoreError(DEFAULT_STORE, `table ${table} has no embedding column`);
      }
      if (Number(column.atttypmod) !== dimensions) {
        throw new StoreError(
          DEFAULT_STORE,
          `dimensions ${dimensions} do not match the column's ${column.atttypmod}`,
        );
      }
      return this.register(client, {
        name: DEFAULT_STORE,
        tableName: table,
        dimensions,
        providers,
        status: "ready",
        schemaVersion: LAYOUT_VERSION,
      });
    });
  }

  /** Builds the vector index and marks the store ready. Blocks writes to this store only. */
  async finalize(name: string, options: FinalizeOptions = {}): Promise<StoreRecord> {
    const { allowEmpty, maintenanceWorkMemMb } = options;
    for (const key of ["lists", "maintenanceWorkMemMb"] as const) {
      const value = options[key];
      if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
        throw new StoreError(name, `${key} must be a positive integer`);
      }
    }
    return this.locked(name, async (client) => {
      const store = await requireStore(client, name);
      if (store.status === "ready") return store;

      const target = storeTable(name);
      const table = assertIdentifier(target.table);
      // ANALYZE only warns when it skips another role's table, which would then look empty
      const [owner] = await client.query(
        "SELECT pg_has_role(current_user, relowner, 'USAGE') AS owned FROM pg_class WHERE oid = to_regclass($1)",
        [table],
      );
      if (!owner) throw new StoreError(name, `table ${table} does not exist`);
      if (owner.owned !== true) {
        throw new StoreError(name, `the current role does not own table ${table}`);
      }
      await setLocal(client, "statement_timeout", "0");
      // Row count from statistics: with forced RLS a count would see no rows
      await client.query(`ANALYZE ${table}`, []);
      const [stats] = await client.query(
        "SELECT reltuples FROM pg_class WHERE oid = to_regclass($1)",
        [table],
      );
      const rows = Math.max(0, Number(stats?.reltuples ?? 0));
      if (rows === 0 && !allowEmpty) {
        throw new StoreError(name, "table is empty; load documents first or pass allowEmpty");
      }
      const features = await readFeatures(client);
      this.logger?.info({ store: name, rows }, "Building store vector index");
      const lists = options.lists ?? listsForRows(rows);
      const neededMb = features.vectorchord ? 0 : ivfflatMemoryMb(store.dimensions, lists);
      await raiseMaintenanceMemory(client, name, neededMb, maintenanceWorkMemMb);
      await run(client, buildVectorIndexDdl(target, features, lists));

      // The store sync skips a store that is still loading, so a ragMigrate that enabled
      // VectorChord during the build has left the swap to us
      await client.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [STORES_LOCK]);
      const latest = await readFeatures(client);
      if (latest.vectorchord && !features.vectorchord) {
        await run(client, buildVectorIndexDdl(target, latest, lists));
        const ivfflat = assertIdentifier(`${target.indexPrefix}embedding_ivfflat`);
        await run(client, [`DROP INDEX IF EXISTS ${ivfflat}`]);
      }
      // ANALYZE keeps the pending lists of a bulk load, and they make the planner skip GIN indexes
      await client.query(
        "SELECT gin_clean_pending_list(i.indexrelid) FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am a ON a.oid = c.relam WHERE i.indrelid = to_regclass($1) AND a.amname = 'gin'",
        [table],
      );
      const updated = await client.query(
        "UPDATE rag_stores SET status = 'ready', updated_at = NOW() WHERE name = $1 RETURNING name",
        [name],
      );
      assertUpdated(name, updated);
      return { ...store, status: "ready" };
    });
  }

  /** Replaces provider refs. Anything that would change stored data is rejected. */
  async update(name: string, providers: Partial<StoreProviders>): Promise<StoreRecord> {
    for (const key of Object.keys(providers)) {
      if (!(PROVIDER_KEYS as readonly string[]).includes(key)) {
        throw new StoreError(name, `"${key}" cannot be updated`);
      }
    }
    for (const key of PROVIDER_KEYS) {
      const ref = providers[key];
      if (ref) this.parseRef(name, key, ref);
    }

    return this.locked(name, async (client) => {
      const store = await requireStore(client, name);
      const merged: Partial<StoreProviders> = { ...store.providers };
      for (const key of PROVIDER_KEYS) {
        if (!Object.hasOwn(providers, key)) continue;
        const current = store.providers[key];
        const next = providers[key];
        if (!current && !next) continue;
        if (!current || !next) {
          throw new StoreError(name, `cannot add or remove the ${key}; create a new store`);
        }
        if (current.type !== next.type) {
          throw new StoreError(name, `cannot change the ${key} type; create a new store`);
        }
        const changed = this.registry.dataOptionsChanged(key, current, next);
        if (changed.length > 0) {
          throw new StoreError(
            name,
            `cannot change ${key} options ${changed.join(", ")}; create a new store`,
          );
        }
        merged[key] = next;
      }
      const config = JSON.stringify(merged);
      const updated = await client.query(
        "UPDATE rag_stores SET config = $2::text::jsonb, updated_at = NOW() WHERE name = $1 RETURNING name",
        [name, config],
      );
      assertUpdated(name, updated);
      return { ...store, providers: JSON.parse(config) as StoreProviders };
    });
  }

  async get(name: string): Promise<StoreRecord | null> {
    return this.txProvider.withConnection((client) => readStore(client, name));
  }

  // Refs are stored in rag_stores.config, which grantTo roles can read: an unexpected key could
  // hold a secret. Messages name kinds, keys and paths, never values.
  private parseRef(store: string, kind: (typeof PROVIDER_KEYS)[number], ref: ProviderRef): void {
    const problems = checkProviderRef(this.registry, kind, ref);
    if (problems.length === 0) return;
    // A ref whose only fault is an unregistered type throws UnknownProviderError.
    if (problems.every(({ path }) => path === "type") && typeof ref.type === "string" && ref.type) {
      this.registry.get(kind, ref.type);
    }
    const reasons = problems.map(
      ({ path, message }) => `${path ? `${kind}.${path}` : kind}: ${message}`,
    );
    throw new StoreError(store, reasons.join("; "));
  }

  /** Validates every ref and returns them as they will be stored. */
  private parseProviders(store: string, def: AdoptDefinition): StoreProviders {
    const providers: Partial<StoreProviders> = {};
    this.parseRef(store, "embedder", def.embedder);
    for (const key of PROVIDER_KEYS) {
      const ref = def[key];
      if (!ref) continue;
      this.parseRef(store, key, ref);
      providers[key] = ref;
    }
    // JSON round trip drops undefined, matching what JSONB hands back
    return JSON.parse(JSON.stringify(providers)) as StoreProviders;
  }

  private locked<T>(name: string, fn: (client: SqlClient) => Promise<T>): Promise<T> {
    return this.txProvider.withConnection((client) =>
      lockedTransaction(client, this.manageTransaction, storeLockKey(name), () => fn(client)),
    );
  }

  /** Returns the existing store when the definition matches it, else throws naming what differs. */
  private sameDefinition(
    existing: StoreRecord,
    dimensions: number,
    providers: StoreProviders,
  ): StoreRecord {
    const fixed = existing.dimensions === dimensions ? [] : ["dimensions"];
    const updatable: string[] = [];
    for (const key of PROVIDER_KEYS) {
      const current = existing.providers[key];
      const next = providers[key];
      if (!current && !next) continue;
      if (!current || !next) {
        fixed.push(key);
      } else if (current.type !== next.type) {
        fixed.push(`${key}.type`);
      } else {
        if (current.connection !== next.connection) updatable.push(`${key}.connection`);
        const data = this.registry.dataOptionsChanged(key, current, next);
        for (const option of Object.keys({ ...current.options, ...next.options })) {
          if (deepEqual(current.options?.[option], next.options?.[option])) continue;
          (data.includes(option) ? fixed : updatable).push(`${key}.options.${option}`);
        }
      }
    }
    if (fixed.length + updatable.length === 0) return existing;
    const hint = fixed.length === 0 ? "; change it with update()" : "";
    throw new StoreError(
      existing.name,
      `already exists with a different definition: ${[...fixed, ...updatable].join(", ")}${hint}`,
    );
  }

  /** Grants access to the table, then inserts its `rag_stores` row. */
  private async register(client: SqlClient, store: StoreRecord): Promise<StoreRecord> {
    const table = assertIdentifier(store.tableName);
    for (const role of this.grantTo) {
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${table} TO "${role}"`, []);
      await client.query(`GRANT SELECT ON rag_stores TO "${role}"`, []);
    }
    await client.query(
      "INSERT INTO rag_stores (name, table_name, dimensions, config, status, schema_version) VALUES ($1, $2, $3, $4::text::jsonb, $5, $6)",
      [
        store.name,
        table,
        store.dimensions,
        JSON.stringify(store.providers),
        store.status,
        store.schemaVersion,
      ],
    );
    this.logger?.info({ store: store.name, table }, "Store registered");
    return store;
  }
}

/** An unknown key could hold a secret. The message names the key, never its value. */
function refuseUnknownKeys(store: string, value: object, known: string[]): void {
  const unknown = Object.keys(value).find((key) => !known.includes(key));
  if (unknown !== undefined) throw new StoreError(store, `${unknown}: unknown key`);
}

async function run(client: SqlClient, statements: string[]): Promise<void> {
  for (const sql of statements) await client.query(sql, []);
}

async function requireStore(client: SqlClient, name: string): Promise<StoreRecord> {
  const store = await readStore(client, name);
  if (!store) throw new StoreError(name, "does not exist");
  return store;
}

/** With RLS on rag_stores, an UPDATE by a role that does not own it matches no row. */
function assertUpdated(store: string, rows: unknown[]): void {
  if (rows.length === 0) throw new StoreError(store, "the current role cannot write rag_stores");
}

/** Sets a Postgres setting until the end of the transaction. */
async function setLocal(client: SqlClient, setting: string, value: string): Promise<void> {
  await client.query("SELECT set_config($1, $2, true)", [setting, value]);
}

/** Raises maintenance_work_mem to `overrideMb`, or else to the `neededMb` of the index build. */
async function raiseMaintenanceMemory(
  client: SqlClient,
  store: string,
  neededMb: number,
  overrideMb?: number,
): Promise<void> {
  // pg_settings reports this one in kB
  const [row] = await client.query(
    "SELECT setting FROM pg_settings WHERE name = 'maintenance_work_mem'",
    [],
  );
  const targetMb = overrideMb ?? neededMb;
  if (targetMb * 1024 <= Number(row?.setting)) return;
  if (overrideMb === undefined && neededMb > MAX_AUTO_MEMORY_MB) {
    throw new StoreError(
      store,
      `the index build needs ${neededMb} MB of maintenance_work_mem; pass maintenanceWorkMemMb: ${neededMb} to allow it, or fewer lists`,
    );
  }
  await setLocal(client, "maintenance_work_mem", `${targetMb}MB`);
}

/** Equality of JSON values that ignores key order (JSONB reorders keys). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (k) =>
        Object.hasOwn(b, k) &&
        deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

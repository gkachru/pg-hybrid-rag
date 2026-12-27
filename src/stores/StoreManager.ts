import { withTransaction } from "../adapters/pgContext.js";
import { assertIdentifier, DEFAULT_TABLE } from "../adapters/tableName.js";
import type { ProviderRegistry } from "../config/registry.js";
import type { ProviderRef, StoreProviders, StoreRecord } from "../config/types.js";
import { StoreError } from "../errors.js";
import type { RagLogger, SqlClient, TransactionProvider } from "../interfaces.js";
import {
  buildCreateDdl,
  buildVectorIndexDdl,
  listsForRows,
  STORES_LOCK,
  storeTable,
} from "./storeDdl.js";
import { readFeatures, readStore } from "./storeRows.js";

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

const STORE_NAME = /^[a-z][a-z0-9_]{0,29}$/;
const DEFAULT_STORE = "default";
const SCHEMA_VERSION = 1;
const MAX_DIMENSIONS = 2000;
const PROVIDER_KEYS = ["embedder", "normalizer", "segmenter"] as const;
const REF_KEYS = ["type", "connection", "options"];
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
    if (!STORE_NAME.test(name) || name === DEFAULT_STORE) {
      throw new StoreError(
        name,
        `name must match ${STORE_NAME.source} and not be "${DEFAULT_STORE}"`,
      );
    }
    if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > MAX_DIMENSIONS) {
      throw new StoreError(name, `dimensions must be an integer from 1 to ${MAX_DIMENSIONS}`);
    }
    const providers = this.parseProviders(name, def);

    return this.locked(name, async (client) => {
      const existing = await readStore(client, name);
      if (existing) return sameDefinition(existing, dimensions, providers);

      const { table } = storeTable(name);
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
        schemaVersion: SCHEMA_VERSION,
      });
    });
  }

  /** Registers the existing `rag_documents` table as the ready `default` store. */
  async adopt(def: AdoptDefinition): Promise<StoreRecord> {
    const { dimensions } = def;
    refuseUnknownKeys(DEFAULT_STORE, def, ADOPT_KEYS);
    const providers = this.parseProviders(DEFAULT_STORE, def);

    return this.locked(DEFAULT_STORE, async (client) => {
      const existing = await readStore(client, DEFAULT_STORE);
      if (existing) return sameDefinition(existing, dimensions, providers);

      // pgvector keeps the vector size in atttypmod
      const [column] = await client.query(
        "SELECT atttypmod FROM pg_attribute WHERE attrelid = to_regclass($1) AND attname = 'embedding' AND NOT attisdropped",
        [DEFAULT_TABLE],
      );
      if (!column) {
        throw new StoreError(DEFAULT_STORE, `table ${DEFAULT_TABLE} has no embedding column`);
      }
      if (Number(column.atttypmod) !== dimensions) {
        throw new StoreError(
          DEFAULT_STORE,
          `dimensions ${dimensions} do not match the column's ${column.atttypmod}`,
        );
      }
      return this.register(client, {
        name: DEFAULT_STORE,
        tableName: DEFAULT_TABLE,
        dimensions,
        providers,
        status: "ready",
        schemaVersion: SCHEMA_VERSION,
      });
    });
  }

  /** Builds the vector index and marks the store ready. Blocks writes to this store only. */
  async finalize(
    name: string,
    options: { lists?: number; allowEmpty?: boolean } = {},
  ): Promise<StoreRecord> {
    const { lists, allowEmpty } = options;
    if (lists !== undefined && (!Number.isInteger(lists) || lists < 1)) {
      throw new StoreError(name, "lists must be a positive integer");
    }
    return this.locked(name, async (client) => {
      const store = await requireStore(client, name);
      if (store.status === "ready") return store;

      const target = storeTable(name);
      const table = assertIdentifier(target.table);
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
      await run(client, buildVectorIndexDdl(target, features, lists ?? listsForRows(rows)));
      await client.query(
        "UPDATE rag_stores SET status = 'ready', updated_at = NOW() WHERE name = $1",
        [name],
      );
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
      await client.query(
        "UPDATE rag_stores SET config = $2::text::jsonb, updated_at = NOW() WHERE name = $1",
        [name, config],
      );
      return { ...store, providers: JSON.parse(config) as StoreProviders };
    });
  }

  async get(name: string): Promise<StoreRecord | null> {
    return this.txProvider.withConnection((client) => readStore(client, name));
  }

  private parseRef(store: string, kind: (typeof PROVIDER_KEYS)[number], ref: ProviderRef): void {
    assertRefShape(store, kind, ref);
    const definition = this.registry.get(kind, ref.type);
    if (definition.requiresConnection && !ref.connection) {
      throw new StoreError(store, `${kind} "${ref.type}" requires a connection`);
    }
    definition.parse(ref.options ?? {});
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
      withTransaction(client, this.manageTransaction, async () => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          `pg-hybrid-rag:store:${name}`,
        ]);
        return fn(client);
      }),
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

// Refs are stored in rag_stores.config, which grantTo roles can read: an unexpected key could
// hold a secret. Messages name keys only, never values.
function assertRefShape(store: string, kind: string, ref: unknown): void {
  if (!isPlainObject(ref)) throw new StoreError(store, `${kind} must be an object`);
  refuseUnknownKeys(store, ref, REF_KEYS, `${kind}.`);
  const { type, connection, options } = ref;
  if (typeof type !== "string" || type === "") {
    throw new StoreError(store, `${kind}.type must be a non-empty string`);
  }
  if (connection !== undefined && (typeof connection !== "string" || connection === "")) {
    throw new StoreError(store, `${kind}.connection must be a non-empty string`);
  }
  if (options !== undefined && !isPlainObject(options)) {
    throw new StoreError(store, `${kind}.options must be an object`);
  }
}

function refuseUnknownKeys(store: string, value: object, known: string[], prefix = ""): void {
  const unknown = Object.keys(value).find((key) => !known.includes(key));
  if (unknown !== undefined) throw new StoreError(store, `${prefix}${unknown}: unknown key`);
}

/** JSON objects only: arrays and class instances are not accepted. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

async function run(client: SqlClient, statements: string[]): Promise<void> {
  for (const sql of statements) await client.query(sql, []);
}

async function requireStore(client: SqlClient, name: string): Promise<StoreRecord> {
  const store = await readStore(client, name);
  if (!store) throw new StoreError(name, "does not exist");
  return store;
}

/** Returns the existing store when the definition matches it, else throws. */
function sameDefinition(
  existing: StoreRecord,
  dimensions: number,
  providers: StoreProviders,
): StoreRecord {
  if (existing.dimensions !== dimensions || !deepEqual(existing.providers, providers)) {
    throw new StoreError(existing.name, "already exists with a different definition");
  }
  return existing;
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

import { withTransaction } from "../adapters/pgContext.js";
import { assertIdentifier, type StoreTable } from "../adapters/tableName.js";
import type { StoreFeatures } from "../config/types.js";
import type { SqlClient } from "../interfaces.js";
import {
  buildFeatureDdl,
  buildRlsDdl,
  buildStoresRlsDdl,
  buildVectorIndexDdl,
  DEFAULT_STORE,
  STORES_LOCK,
  storeLockKey,
  storeTable,
} from "./storeDdl.js";
import { lockedTransaction, readFeatures, takeLock } from "./storeRows.js";

export type WithConnection = <T>(fn: (client: SqlClient) => Promise<T>) => Promise<T>;

/** A store table layout change: statements that bring a table up to `version`. */
export interface StoreUpgrade {
  version: number;
  statements(target: StoreTable): string[];
}

/** Layout changes since schema version 1. The highest version must equal LAYOUT_VERSION. */
export const UPGRADES: StoreUpgrade[] = [];

/** The RLS a table must have, and the lock that serializes adding it. */
interface RlsTarget {
  table: string;
  lockKey: string;
  force: boolean;
  /** With `force`, the FORCE statement comes last. */
  statements: string[];
}

/** The rules of migration 026, for databases where it was not applied. */
const SHARED_RLS: RlsTarget[] = [
  {
    table: "rag_pipeline_configs",
    lockKey: "pg-hybrid-rag:shared-rls",
    force: true,
    statements: buildRlsDdl("rag_pipeline_configs", true),
  },
  {
    table: "rag_stores",
    lockKey: "pg-hybrid-rag:shared-rls",
    force: false,
    statements: buildStoresRlsDdl(),
  },
];

/**
 * Bring every store table up to date with the database's features and the current layout, and
 * isolate `rag_pipeline_configs` and `rag_stores` when `rag_documents` has RLS.
 * Does nothing without `rag_stores`. The `default` store is left to the migrations.
 *
 * A store's lock is taken only when the catalog shows something to change: a finalize() can hold
 * it for as long as its index build takes.
 */
export async function syncStores(
  withConn: WithConnection,
  transactional: boolean,
  upgrades: StoreUpgrade[] = UPGRADES,
): Promise<void> {
  const [found] = await withConn((client) =>
    client.query<{ reg: string | null }>("SELECT to_regclass('rag_stores') AS reg", []),
  );
  if (!found?.reg) return;

  // Waits for every create() in flight; a later one sees the migrated features itself.
  // The list is read after that transaction: inside it, a repeatable read snapshot would be older
  // than the lock. Setting the isolation level instead would fail for a provider that has already
  // run a query in a transaction of its own, which ragMigrate has always accepted.
  await withConn((client) =>
    withTransaction(client, transactional, () => takeLock(client, STORES_LOCK)),
  );
  const rows = await withConn((client) =>
    client.query<{ name: string }>("SELECT name FROM rag_stores ORDER BY name", []),
  );
  const names = rows.map((row) => row.name).filter((name) => name !== DEFAULT_STORE);
  const features = await withConn(readFeatures);

  // RLS first, on every table, so that a later failure cannot leave a store unisolated.
  // One table that cannot be isolated must not stop the others.
  if (features.rls) {
    const failures: unknown[] = [];
    const attempt = (sync: () => Promise<void>) => sync().catch((err) => void failures.push(err));
    for (const target of SHARED_RLS) {
      await attempt(() => syncRls(withConn, transactional, target));
    }
    for (const name of names) {
      await attempt(async () => {
        const { table } = storeTable(name);
        await syncRls(withConn, transactional, {
          table,
          lockKey: storeLockKey(name),
          force: features.forceRls,
          statements: buildRlsDdl(table, features.forceRls),
        });
      });
    }
    if (failures.length > 0) throw failures[0];
  }

  const ordered = [...upgrades].sort((a, b) => a.version - b.version);
  for (const name of names) {
    if (await withConn((client) => isStoreCurrent(client, name, features, ordered))) continue;
    await withConn((client) =>
      lockedTransaction(client, transactional, storeLockKey(name), () =>
        syncStore(client, name, features, ordered),
      ),
    );
  }
}

/**
 * Apply RLS where the catalog shows it missing: reapplying takes an exclusive lock. The
 * statements can run twice, so an old snapshot under the lock does no harm.
 */
async function syncRls(
  withConn: WithConnection,
  transactional: boolean,
  target: RlsTarget,
): Promise<void> {
  if ((await withConn((client) => missingRls(client, target))).length === 0) return;
  await withConn((client) =>
    withTransaction(client, transactional, async () => {
      await takeLock(client, target.lockKey);
      await run(client, await missingRls(client, target));
    }),
  );
}

async function missingRls(client: SqlClient, target: RlsTarget): Promise<string[]> {
  const { table, statements, force } = target;
  const policy = statements.join("\n").match(/CREATE POLICY (\S+)/)?.[1];
  const [state] = await client.query<{ rls: boolean; forced: boolean; policy: boolean }>(
    `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
  EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = $2) AS policy
FROM pg_class c WHERE c.oid = to_regclass($1)`,
    [table, policy],
  );
  if (!state?.rls || !state.policy) return statements;
  return force && !state.forced ? statements.slice(-1) : [];
}

/** The indexes on this table. Looked up by table: another schema's same names do not count. */
async function existing(client: SqlClient, table: string): Promise<Set<string>> {
  const rows = await client.query<{ name: string }>(
    "SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = to_regclass($1)",
    [table],
  );
  return new Set(rows.map((row) => row.name));
}

const indexName = (statement: string): string => statement.match(/IF NOT EXISTS (\S+)/)?.[1] ?? "";

interface StoreState {
  status: string;
  schema_version: number | string;
}

async function readState(client: SqlClient, name: string): Promise<StoreState | undefined> {
  const [row] = await client.query<StoreState>(
    "SELECT status, schema_version FROM rag_stores WHERE name = $1",
    [name],
  );
  return row;
}

const pendingUpgrades = (state: StoreState, upgrades: StoreUpgrade[]): StoreUpgrade[] =>
  upgrades.filter((u) => u.version > Number(state.schema_version));

/** Statements for the feature indexes this store lacks, and the ivfflat index vchordrq replaces. */
async function pendingIndexDdl(
  client: SqlClient,
  target: StoreTable,
  state: StoreState,
  features: StoreFeatures,
): Promise<string[]> {
  const indexes = buildFeatureDdl(target, { ...features, rls: false });
  // A loading store has no vector index yet; finalize() builds it.
  const swap = features.vectorchord && state.status === "ready";
  // vchordrq takes no lists.
  if (swap) indexes.push(...buildVectorIndexDdl(target, features, 1));
  const present = await existing(client, target.table);
  const pending = indexes.filter((statement) => !present.has(indexName(statement)));
  // Last: vchordrq is on the table by then.
  const ivfflat = assertIdentifier(`${target.indexPrefix}embedding_ivfflat`);
  if (swap && present.has(ivfflat)) pending.push(`DROP INDEX IF EXISTS ${ivfflat}`);
  return pending;
}

async function isStoreCurrent(
  client: SqlClient,
  name: string,
  features: StoreFeatures,
  upgrades: StoreUpgrade[],
): Promise<boolean> {
  const state = await readState(client, name);
  if (!state) return true;
  if (pendingUpgrades(state, upgrades).length > 0) return false;
  return (await pendingIndexDdl(client, storeTable(name), state, features)).length === 0;
}

/** Runs under the store's lock, so it reads again what isStoreCurrent() read. */
async function syncStore(
  client: SqlClient,
  name: string,
  features: StoreFeatures,
  upgrades: StoreUpgrade[],
): Promise<void> {
  const state = await readState(client, name);
  if (!state) return;
  const target = storeTable(name);

  const pending = pendingUpgrades(state, upgrades);
  for (const upgrade of pending) await run(client, upgrade.statements(target));
  const latest = pending.at(-1);
  if (latest) {
    await client.query(
      "UPDATE rag_stores SET schema_version = $2, updated_at = NOW() WHERE name = $1",
      [name, latest.version],
    );
  }
  await run(client, await pendingIndexDdl(client, target, state, features));
}

async function run(client: SqlClient, statements: string[]): Promise<void> {
  for (const statement of statements) await client.query(statement, []);
}

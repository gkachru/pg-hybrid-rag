import { withTransaction } from "../adapters/pgContext.js";
import type { StoreTable } from "../adapters/tableName.js";
import type { StoreFeatures } from "../config/types.js";
import type { SqlClient } from "../interfaces.js";
import {
  buildFeatureDdl,
  buildRlsDdl,
  buildVectorIndexDdl,
  STORES_LOCK,
  storeTable,
} from "./storeDdl.js";
import { readFeatures } from "./storeRows.js";

export type WithConnection = <T>(fn: (client: SqlClient) => Promise<T>) => Promise<T>;

/** A store table layout change: statements that bring a table up to `version`. */
export interface StoreUpgrade {
  version: number;
  statements(target: StoreTable): string[];
}

/** Layout changes since schema version 1, the current one. */
const UPGRADES: StoreUpgrade[] = [];

/**
 * Bring every store table up to date with the database's features and the current layout.
 * Does nothing without `rag_stores`. The `default` store is left to the migrations.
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
  const rows = await withConn((client) =>
    withTransaction(client, transactional, async () => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [STORES_LOCK]);
      return client.query<{ name: string }>("SELECT name FROM rag_stores ORDER BY name", []);
    }),
  );
  const names = rows.map((row) => row.name).filter((name) => name !== "default");
  if (names.length === 0) return;
  const features = await withConn(readFeatures);

  // RLS first, on every table, so that a later failure cannot leave a store unisolated.
  // One table that cannot be isolated must not stop the others.
  if (features.rls) {
    const failures: unknown[] = [];
    for (const name of names) {
      try {
        await withConn((client) =>
          withTransaction(client, transactional, () => syncRls(client, name, features.forceRls)),
        );
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length > 0) throw failures[0];
  }

  const ordered = [...upgrades].sort((a, b) => a.version - b.version);
  for (const name of names) {
    await withConn((client) =>
      withTransaction(client, transactional, () => syncStore(client, name, features, ordered)),
    );
  }
}

/** Apply tenant isolation where the catalog shows it missing: reapplying takes an exclusive lock. */
async function syncRls(client: SqlClient, name: string, force: boolean): Promise<void> {
  await lock(client, name);
  const { table } = storeTable(name);
  const statements = buildRlsDdl(table, force);
  const policy = statements.join("\n").match(/CREATE POLICY (\S+)/)?.[1];
  const [state] = await client.query<{ rls: boolean; forced: boolean; policy: boolean }>(
    `SELECT c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
  EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = $2) AS policy
FROM pg_class c WHERE c.oid = to_regclass($1)`,
    [table, policy],
  );
  if (!state?.rls || !state.policy) await run(client, statements);
  // FORCE is the last statement of a forced policy set.
  else if (force && !state.forced) await run(client, statements.slice(-1));
}

/** Same lock as StoreManager, so the row and table cannot change under us. */
async function lock(client: SqlClient, name: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`pg-hybrid-rag:store:${name}`]);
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

async function syncStore(
  client: SqlClient,
  name: string,
  features: StoreFeatures,
  upgrades: StoreUpgrade[],
): Promise<void> {
  await lock(client, name);
  const [row] = await client.query<{ status: string; schema_version: number | string }>(
    "SELECT status, schema_version FROM rag_stores WHERE name = $1",
    [name],
  );
  if (!row) return;
  const target = storeTable(name);

  const pending = upgrades.filter((u) => u.version > Number(row.schema_version));
  for (const upgrade of pending) await run(client, upgrade.statements(target));
  const latest = pending.at(-1);
  if (latest) {
    await client.query(
      "UPDATE rag_stores SET schema_version = $2, updated_at = NOW() WHERE name = $1",
      [name, latest.version],
    );
  }

  const indexes = buildFeatureDdl(target, { ...features, rls: false });
  // A loading store has no vector index yet; finalize() builds it.
  const swap = features.vectorchord && row.status === "ready";
  // vchordrq takes no lists.
  if (swap) indexes.push(...buildVectorIndexDdl(target, features, 1));
  const ivfflat = `${target.indexPrefix}embedding_ivfflat`;
  const present = await existing(client, target.table);
  await run(
    client,
    indexes.filter((statement) => !present.has(indexName(statement))),
  );
  // vchordrq is on the table by now: it was present, or the statements above created it.
  if (swap && present.has(ivfflat)) await run(client, [`DROP INDEX IF EXISTS ${ivfflat}`]);
}

async function run(client: SqlClient, statements: string[]): Promise<void> {
  for (const statement of statements) await client.query(statement, []);
}

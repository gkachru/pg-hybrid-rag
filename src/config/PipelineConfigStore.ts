import { withTransaction } from "../adapters/pgContext.js";
import { ConfigNotFoundError, ConfigValidationError, StoreError } from "../errors.js";
import type { SqlClient, TransactionProvider } from "../interfaces.js";
import { readFeatures, readStore } from "../stores/storeRows.js";
import type { ProviderRegistry } from "./registry.js";
import type { PipelineConfig, PipelineConfigVersion } from "./types.js";
import { validateConfig } from "./validateConfig.js";

export interface PipelineConfigStoreOptions {
  /** A provider, or a per-tenant one (needed with RLS). */
  txProvider: TransactionProvider | ((tenantId: string) => TransactionProvider);
  registry: ProviderRegistry;
  /** false when the provider already opens a transaction. Default: true. */
  manageTransaction?: boolean;
}

interface ConfigRow {
  tenant_id: string;
  name: string;
  version: number | string;
  store: string;
  config: PipelineConfig | string;
  active: boolean;
  created_at: Date | string;
}

const COLUMNS = "tenant_id, name, version, store, config, active, created_at";

/** Versioned pipeline configs per tenant, in `rag_pipeline_configs`. */
export class PipelineConfigStore {
  constructor(private readonly options: PipelineConfigStoreOptions) {}

  /** Validate and store a new, inactive version. Returns its number. */
  async save(tenantId: string, name: string, config: unknown): Promise<number> {
    const valid = validateConfig(config, this.options.registry);
    return this.locked(tenantId, name, async (client) => {
      const target = await readStore(client, valid.store);
      if (!target) throw new StoreError(valid.store, "does not exist");
      const { chunker } = valid.index;
      // The built-in chunker takes a segmenter only in token-limit mode; fail here, not at load.
      if (
        target.providers.segmenter &&
        chunker.type === "built-in" &&
        chunker.options?.chunkSize !== undefined
      ) {
        throw new ConfigValidationError([
          {
            path: "index.chunker.options.chunkSize",
            message: 'cannot be used when the store has a segmenter; use "tokenLimit"',
          },
        ]);
      }
      const [next] = await client.query<{ version: number | string }>(
        `SELECT COALESCE(MAX(version), 0) + 1 AS version FROM rag_pipeline_configs WHERE tenant_id = $1 AND name = $2`,
        [tenantId, name],
      );
      const version = Number(next?.version);
      await client.query(
        `INSERT INTO rag_pipeline_configs (tenant_id, name, version, store, config) VALUES ($1, $2, $3, $4, $5::text::jsonb)`,
        [tenantId, name, version, valid.store, JSON.stringify(valid)],
      );
      return version;
    });
  }

  /** Make one version the active one. Its store must be ready. */
  async activate(tenantId: string, name: string, version: number): Promise<void> {
    await this.locked(tenantId, name, async (client) => {
      const found = await this.select(client, tenantId, name, version);
      if (!found) throw new ConfigNotFoundError(tenantId, name, version);
      const storeName = found.config.store;
      const store = await readStore(client, storeName);
      if (!store) throw new StoreError(storeName, "does not exist");
      if (store.status !== "ready") throw new StoreError(storeName, "is still loading");
      if (found.config.database?.fts?.type === "bm25" && !(await readFeatures(client)).bm25) {
        throw new StoreError(storeName, "needs the BM25 feature, which the database does not have");
      }
      // Deactivate first: the partial unique index allows one active row per (tenant, name).
      await client.query(
        `UPDATE rag_pipeline_configs SET active = false WHERE tenant_id = $1 AND name = $2 AND active`,
        [tenantId, name],
      );
      await client.query(
        `UPDATE rag_pipeline_configs SET active = true WHERE tenant_id = $1 AND name = $2 AND version = $3`,
        [tenantId, name, version],
      );
    });
  }

  /** The given version, or the active one. */
  async get(
    tenantId: string,
    name: string,
    version?: number,
  ): Promise<PipelineConfigVersion | null> {
    return this.provider(tenantId).withConnection((client) =>
      this.select(client, tenantId, name, version),
    );
  }

  /** Every version of every config of the tenant, by name and version. */
  async list(tenantId: string): Promise<PipelineConfigVersion[]> {
    const rows = await this.provider(tenantId).withConnection((client) =>
      client.query<ConfigRow>(
        `SELECT ${COLUMNS} FROM rag_pipeline_configs WHERE tenant_id = $1 ORDER BY name, version`,
        [tenantId],
      ),
    );
    return rows.map(toVersion);
  }

  private async select(
    client: SqlClient,
    tenantId: string,
    name: string,
    version?: number,
  ): Promise<PipelineConfigVersion | null> {
    const [row] = await client.query<ConfigRow>(
      `SELECT ${COLUMNS} FROM rag_pipeline_configs WHERE tenant_id = $1 AND name = $2 AND ${
        version === undefined ? "active" : "version = $3"
      }`,
      version === undefined ? [tenantId, name] : [tenantId, name, version],
    );
    return row ? toVersion(row) : null;
  }

  private provider(tenantId: string): TransactionProvider {
    const { txProvider } = this.options;
    return typeof txProvider === "function" ? txProvider(tenantId) : txProvider;
  }

  /** One transaction holding the per-config advisory lock. */
  private locked<T>(
    tenantId: string,
    name: string,
    fn: (client: SqlClient) => Promise<T>,
  ): Promise<T> {
    return this.provider(tenantId).withConnection((client) =>
      withTransaction(client, this.options.manageTransaction ?? true, async () => {
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
          `pg-hybrid-rag:config:${tenantId}:${name}`,
        ]);
        return fn(client);
      }),
    );
  }
}

function toVersion(row: ConfigRow): PipelineConfigVersion {
  return {
    tenantId: row.tenant_id,
    name: row.name,
    version: Number(row.version),
    config: typeof row.config === "string" ? JSON.parse(row.config) : row.config,
    active: row.active,
    createdAt: new Date(row.created_at),
  };
}

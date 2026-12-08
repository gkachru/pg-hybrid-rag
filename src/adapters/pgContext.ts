import type { SqlClient, TransactionProvider } from "../interfaces.js";

/** Shared adapter state handed to the pg* modules by PostgresRagDatabase. */
export interface PgContext {
  txProvider: TransactionProvider;
  manageTransaction: boolean;
  /** PostgresRagDatabase.runTuned, bound. */
  runTuned(
    client: SqlClient,
    gucs: Array<{ name: string; value: string }>,
    sql: string,
    params: unknown[],
  ): Promise<Record<string, unknown>[]>;
  /** The vector-leg GUC list (probes, + iterative_scan/max_probes when iterative). */
  vectorGucs(): Array<{ name: string; value: string }>;
  iterative: boolean;
  /** Throws when embeddingDimensions is set and the "[a,b,..]" literal has another length. */
  checkEmbedding(embeddingStr: string): void;
}

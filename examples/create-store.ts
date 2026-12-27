/**
 * Setup script for a store: one documents table per embedding model.
 * No model is called; the store only records which connection name its embedder uses.
 *
 * Usage:
 *   bun run examples/create-store.ts              # create the table (status: loading)
 *   bun run examples/create-store.ts --finalize   # after loading documents: build the vector index
 *
 * Run it as the role that ran ragMigrate, with migrations already applied.
 *
 * Environment:
 *   DATABASE_URL          connection string of the setup role
 *   STORE_NAME            store name, e.g. bge_m3 ("default" adopts the existing rag_documents)
 *   STORE_DIMENSIONS      vector size of the model (create only)
 *   EMBEDDING_MODEL       model name (create only)
 *   EMBEDDING_CONNECTION  connection name your app maps to a URL and key (create only)
 *   QUERY_PREFIX          query prefix, may be empty (create only)
 *   DOCUMENT_PREFIX       document prefix, may be empty (create only)
 *   STORE_NORMALIZER      "language" to normalize text before storing it (optional)
 *   MAINTENANCE_WORK_MEM_MB  memory for the index build, when --finalize asks for it (optional)
 *   APP_ROLE              application role to grant access to (optional)
 */

import postgres from "postgres";
import { createDefaultRegistry, type SqlClient, StoreManager } from "../src/index.js";

function env(name: string, { allowEmpty = false } = {}): string {
  const value = process.env[name];
  if (value === undefined || (value === "" && !allowEmpty)) {
    console.error(`Missing required env var: ${name}`);
    process.exit(1);
  }
  return value;
}

const sql = postgres(env("DATABASE_URL"), { max: 1, onnotice: () => {} });

const stores = new StoreManager({
  // StoreManager opens its own transaction, so the provider only has to pin one connection.
  txProvider: {
    async withConnection<T>(fn: (client: SqlClient) => Promise<T>): Promise<T> {
      const reserved = await sql.reserve();
      try {
        return await fn({
          async query<R = Record<string, unknown>>(text: string, params: unknown[]): Promise<R[]> {
            return (await reserved.unsafe(
              text,
              params as postgres.ParameterOrJSON<never>[],
            )) as R[];
          },
        });
      } finally {
        reserved.release();
      }
    },
  },
  registry: createDefaultRegistry(),
  grantTo: process.env.APP_ROLE ? [process.env.APP_ROLE] : [],
});

async function main() {
  const name = env("STORE_NAME");
  if (process.argv.includes("--finalize")) {
    const memory = process.env.MAINTENANCE_WORK_MEM_MB;
    const store = await stores.finalize(name, {
      maintenanceWorkMemMb: memory ? Number(memory) : undefined,
    });
    console.log(`Store ${store.name} (${store.tableName}) is ${store.status}`);
    return;
  }

  const definition = {
    dimensions: Number(env("STORE_DIMENSIONS")),
    embedder: {
      type: "openai-compatible",
      connection: env("EMBEDDING_CONNECTION"),
      options: {
        model: env("EMBEDDING_MODEL"),
        queryPrefix: env("QUERY_PREFIX", { allowEmpty: true }),
        documentPrefix: env("DOCUMENT_PREFIX", { allowEmpty: true }),
      },
    },
    normalizer: process.env.STORE_NORMALIZER ? { type: process.env.STORE_NORMALIZER } : undefined,
  };
  const store =
    name === "default"
      ? await stores.adopt(definition)
      : await stores.create({ name, ...definition });
  console.log(`Store ${store.name} (${store.tableName}) is ${store.status}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => sql.end({ timeout: 5 }));

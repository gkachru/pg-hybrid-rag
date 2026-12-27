import { describe, expect, it, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SqlClient } from "../src/interfaces.js";
import { ragMigrate } from "../src/migrate.js";
import { buildRlsDdl, buildStoresRlsDdl } from "../src/stores/storeDdl.js";

const sqlDir = join(import.meta.dir, "..", "sql");
const TABLES = "025_pipeline_configs.sql";
const RLS = "026_pipeline_configs_rls.sql";
const TRIGGER = "027_trigger_language_cast.sql";

/** The file without `--` comments, whitespace collapsed. */
function statements(file: string): string {
  return readFileSync(join(sqlDir, file), "utf-8")
    .replace(/--.*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function applied(options: Parameters<typeof ragMigrate>[1]): Promise<string[]> {
  const names: string[] = [];
  const client: SqlClient = {
    // biome-ignore lint/suspicious/noExplicitAny: test mock
    query: mock(async (sql: string, params: unknown[]): Promise<any[]> => {
      if (sql.includes("INSERT INTO _rag_migrations")) names.push(params[0] as string);
      return [];
    }),
  };
  await ragMigrate(client, { sqlDir, ...options });
  return names;
}

describe("migration 027", () => {
  it("is applied without options", async () => {
    const names = await applied({});
    expect(names.indexOf(TRIGGER)).toBeGreaterThan(names.indexOf(TABLES));
  });

  it("changes only the cast in the trigger function of 014, and touches no table", () => {
    const original = statements("014_arabic_fts.sql").match(
      /CREATE OR REPLACE FUNCTION rag_documents_tsvector_trigger.*?LANGUAGE plpgsql;/,
    )?.[0];
    expect(statements(TRIGGER).replace("NEW.language::text", "NEW.language")).toBe(original ?? "");
    expect(statements(TRIGGER)).toContain("rag_fts_config(NEW.language::text)");
  });
});

describe("migrations 025 and 026", () => {
  it("test_025_ungated: applies 025 with no options, after 024", async () => {
    const names = await applied({});
    expect(names).toContain(TABLES);
    expect(names.indexOf(TABLES)).toBeGreaterThan(names.indexOf("024_tenant_created_index.sql"));
  });

  it("test_026_only_with_rls", async () => {
    for (const options of [{}, { cjk: true, vectorchord: true, bm25: true }]) {
      expect(await applied(options)).not.toContain(RLS);
    }
    const names = await applied({ rls: true });
    expect(names.indexOf(RLS)).toBeGreaterThan(names.indexOf(TABLES));
  });

  it("test_025_leaves_rag_documents_alone", () => {
    expect(statements(TABLES)).not.toContain("rag_documents");
    expect(statements(RLS)).not.toContain("rag_documents");
  });

  it("creates rag_stores and rag_pipeline_configs with the contract columns", () => {
    const sql = statements(TABLES);
    for (const part of [
      "CREATE TABLE IF NOT EXISTS rag_stores (",
      "name TEXT PRIMARY KEY",
      "table_name TEXT NOT NULL UNIQUE",
      "dimensions INTEGER NOT NULL",
      "config JSONB NOT NULL",
      "status TEXT NOT NULL CHECK (status IN ('loading', 'ready'))",
      "schema_version INTEGER NOT NULL",
      "updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
      "CREATE TABLE IF NOT EXISTS rag_pipeline_configs (",
      "tenant_id UUID",
      "version INTEGER",
      "store TEXT NOT NULL REFERENCES rag_stores(name)",
      "active BOOLEAN NOT NULL DEFAULT false",
      "PRIMARY KEY (tenant_id, name, version)",
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_pipeline_configs_active ON rag_pipeline_configs (tenant_id, name) WHERE active;",
    ]) {
      expect(sql).toContain(part);
    }
  });

  it("026 and the store sync apply the same statements", () => {
    const sync = [...buildRlsDdl("rag_pipeline_configs", true), ...buildStoresRlsDdl()];
    expect(statements(RLS)).toBe(sync.map((s) => `${s.replace(/\s+/g, " ")};`).join(" "));
  });

  it("enables and forces RLS on rag_pipeline_configs with the empty-tenant policy", () => {
    const sql = statements(RLS);
    expect(sql).toContain("ALTER TABLE rag_pipeline_configs ENABLE ROW LEVEL SECURITY;");
    expect(sql).toContain("ALTER TABLE rag_pipeline_configs FORCE ROW LEVEL SECURITY;");
    expect(sql).toContain(
      "CREATE POLICY rag_pipeline_configs_tenant_isolation ON rag_pipeline_configs USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);",
    );
  });
});

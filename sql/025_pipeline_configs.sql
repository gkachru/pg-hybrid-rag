-- Stored pipeline configs. rag_stores lists the documents tables, one per embedding model;
-- rag_pipeline_configs holds the versioned per-tenant index and search configs that point at them.
-- At most one version of a (tenant_id, name) config is active.
CREATE TABLE IF NOT EXISTS rag_stores (
  name           TEXT        PRIMARY KEY,
  table_name     TEXT        NOT NULL UNIQUE,
  dimensions     INTEGER     NOT NULL,
  config         JSONB       NOT NULL,
  status         TEXT        NOT NULL CHECK (status IN ('loading', 'ready')),
  schema_version INTEGER     NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rag_pipeline_configs (
  tenant_id  UUID        NOT NULL,
  name       TEXT        NOT NULL,
  version    INTEGER     NOT NULL,
  store      TEXT        NOT NULL REFERENCES rag_stores(name),
  config     JSONB       NOT NULL,
  active     BOOLEAN     NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, name, version)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_rag_pipeline_configs_active
  ON rag_pipeline_configs (tenant_id, name) WHERE active;

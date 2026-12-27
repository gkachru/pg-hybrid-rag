-- Row-Level Security for the 025 tables. Applied only with { rls: true }; for a database that has
-- RLS but runs ragMigrate without the option, the store sync applies the same rules
-- (src/stores/storeDdl.ts, kept equal by a test).
--
-- rag_pipeline_configs: ENABLE, FORCE (021) and the empty-tenant-safe policy form (022).
ALTER TABLE rag_pipeline_configs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rag_pipeline_configs_tenant_isolation ON rag_pipeline_configs;
CREATE POLICY rag_pipeline_configs_tenant_isolation ON rag_pipeline_configs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
ALTER TABLE rag_pipeline_configs FORCE ROW LEVEL SECURITY;

-- rag_stores is shared by all tenants: every role with SELECT reads it, but only the owner (the
-- role that runs StoreManager) writes it, even when default privileges gave the application role
-- INSERT, UPDATE and DELETE. No FORCE, which would bind the owner too.
ALTER TABLE rag_stores ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS rag_stores_read ON rag_stores;
CREATE POLICY rag_stores_read ON rag_stores FOR SELECT USING (true);

-- Row-Level Security for rag_pipeline_configs: ENABLE, FORCE (021) and the empty-tenant-safe
-- policy form (022). Applied only with { rls: true }. rag_stores has no tenant_id and no policy.
ALTER TABLE rag_pipeline_configs ENABLE ROW LEVEL SECURITY;

ALTER TABLE rag_pipeline_configs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rag_pipeline_configs_tenant_isolation ON rag_pipeline_configs;
CREATE POLICY rag_pipeline_configs_tenant_isolation ON rag_pipeline_configs
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

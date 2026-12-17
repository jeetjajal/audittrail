-- ============================================================================
-- AUDITTRAIL AI — RENDER STAGING EQUIVALENT FOR MIGRATION 008
-- Target Database: audittrail_staging ONLY
-- Purpose:
--   - Replaces sql/008_rls_and_security.sql for Render Managed PostgreSQL
--   - Omits CREATE ROLE ... WITH BYPASSRLS and hardcoded dev passwords
--   - Preserves all 36 tenant-table RLS + FORCE RLS policies, grants,
--     audit/signature DELETE revocations, and performance/vector indexes
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF pg_catalog.current_database() <> 'audittrail_staging' THEN
        RAISE EXCEPTION 'ABORT: Refusing to run on database %', pg_catalog.current_database();
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_app')
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Run sql/staging/001_render_staging_bootstrap.sql first';
    END IF;
END $$;

GRANT USAGE ON SCHEMA public TO audittrail_app, audittrail_readonly_auditor;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO audittrail_app;
REVOKE DELETE ON public.audit_events, public.audit_sequence_counters, public.audit_ledger_anchors, public.electronic_signatures FROM audittrail_app;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO audittrail_readonly_auditor;

-- Standardized Permissive RLS + FORCE RLS across all 36 tenant-owned tables
DO $$
DECLARE
    tbl text;
    tenant_tables text[] := ARRAY[
        'users', 'roles', 'role_permissions', 'user_roles',
        'medical_devices', 'regulatory_approvals', 'device_lots', 'device_units',
        'incidents', 'incident_devices', 'quarantine_records', 'incident_status_history',
        'investigations', 'rca_five_whys', 'rca_fishbone_nodes', 'root_causes',
        'capas', 'capa_actions', 'capa_action_dependencies', 'capa_effectiveness_reviews',
        'documents', 'document_versions', 'entity_attachments',
        'approval_workflows', 'approval_steps', 'electronic_signatures',
        'ai_analyses', 'ai_suggestions', 'ai_human_feedback', 'incident_embeddings',
        'recurring_clusters', 'cluster_incidents', 'audit_reports',
        'audit_sequence_counters', 'audit_events', 'audit_ledger_anchors'
    ];
BEGIN
    FOREACH tbl IN ARRAY tenant_tables
    LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON public.%I;', tbl);
        EXECUTE format('
            CREATE POLICY tenant_isolation_policy ON public.%I
                FOR ALL
                TO audittrail_app, audittrail_readonly_auditor
                USING (organization_id = NULLIF(pg_catalog.current_setting(''app.current_organization_id'', true), '''')::UUID)
                WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting(''app.current_organization_id'', true), '''')::UUID);
        ', tbl);
    END LOOP;
END $$;

-- Canonical organizations policy (exact match required by Migration 011 preflight)
ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organizations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_org ON public.organizations;
CREATE POLICY tenant_isolation_org ON public.organizations
    FOR ALL
    TO audittrail_app, audittrail_readonly_auditor
    USING (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::UUID)
    WITH CHECK (id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::UUID);

-- Performance & Vector Indexes (matches sql/008_rls_and_security.sql)
CREATE INDEX IF NOT EXISTS idx_incidents_tenant_status ON public.incidents (organization_id, status);
CREATE INDEX IF NOT EXISTS idx_incidents_tenant_date ON public.incidents (organization_id, occurrence_date DESC);
CREATE INDEX IF NOT EXISTS idx_incidents_tenant_num ON public.incidents (organization_id, incident_number);
CREATE INDEX IF NOT EXISTS idx_capas_tenant_status ON public.capas (organization_id, status);
CREATE INDEX IF NOT EXISTS idx_capas_tenant_due ON public.capas (organization_id, due_date ASC);
CREATE INDEX IF NOT EXISTS idx_capa_actions_tenant_assignee ON public.capa_actions (organization_id, assignee_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_entity ON public.audit_events (organization_id, entity_name, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_tenant_seq ON public.audit_events (organization_id, sequence_number DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_after_gin ON public.audit_events USING gin (after_state);
CREATE INDEX IF NOT EXISTS idx_audit_events_before_gin ON public.audit_events USING gin (before_state);
CREATE INDEX IF NOT EXISTS idx_ai_analyses_response_gin ON public.ai_analyses USING gin (raw_response_json);

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'vector') THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_incident_embeddings_hnsw ON public.incident_embeddings USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);';
    ELSE
        CREATE INDEX IF NOT EXISTS idx_incident_embeddings_fallback ON public.incident_embeddings (organization_id, incident_id);
    END IF;
END $$;

COMMIT;

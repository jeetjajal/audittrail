-- ============================================================================
-- AUDITTRAIL AI — RENDER STAGING OPTION A ADAPTATION FOR MIGRATION 013
-- Target Database: audittrail_staging ONLY
-- Execution Order: MUST run AFTER 011_transactional_email_outbox.sql
-- Security Design (Option A — No SUPERUSER / No BYPASSRLS):
--   - Preserves ENABLE + FORCE ROW LEVEL SECURITY on public.organizations
--   - Owner role audittrail_tenant_lookup_owner is NOLOGIN, NOSUPERUSER, NOBYPASSRLS
--   - Narrow SELECT-only RLS policy on public.organizations for
--     audittrail_tenant_lookup_owner bound to transaction-local lookup GUCs
--     (returns 0 rows outside fn_auth_lookup_organization_by_atlassian)
--   - Column-level SELECT only (id, is_active, atlassian_installation_id, atlassian_cloud_id)
--   - SECURITY DEFINER with fixed search_path = pg_catalog, pg_temp
--   - PUBLIC & audittrail_readonly_auditor EXECUTE revoked; granted only to audittrail_app
-- ============================================================================

BEGIN;

DO $$
DECLARE
    v_org_rel RECORD;
    v_app_role RECORD;
    v_owner_role RECORD;
    v_public_create BOOLEAN := FALSE;
BEGIN
    IF pg_catalog.current_database() <> 'audittrail_staging' THEN
        RAISE EXCEPTION 'ABORT: Refusing to run on database %', pg_catalog.current_database();
    END IF;

    SELECT c.relrowsecurity, c.relforcerowsecurity
    INTO v_org_rel
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'organizations' AND c.relkind = 'r';

    IF NOT FOUND OR NOT v_org_rel.relrowsecurity OR NOT v_org_rel.relforcerowsecurity THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: public.organizations must have ENABLE and FORCE ROW LEVEL SECURITY';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
        WHERE n.nspname = 'public' AND a.grantee = 0 AND a.privilege_type = 'CREATE'
    ) INTO v_public_create;

    IF v_public_create THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: PUBLIC holds CREATE privilege on schema public';
    END IF;

    SELECT r.rolsuper, r.rolbypassrls
    INTO v_app_role
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'audittrail_app';

    IF NOT FOUND OR v_app_role.rolsuper OR v_app_role.rolbypassrls THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: audittrail_app must exist and hold NOSUPERUSER NOBYPASSRLS';
    END IF;

    SELECT r.oid, r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolbypassrls
    INTO v_owner_role
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'audittrail_tenant_lookup_owner';

    IF NOT FOUND OR v_owner_role.rolcanlogin OR v_owner_role.rolinherit OR v_owner_role.rolsuper OR v_owner_role.rolbypassrls THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: audittrail_tenant_lookup_owner must exist with NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS';
    END IF;
END $$;

-- 1. Minimal Schema & Column-Level SELECT Grants
GRANT USAGE ON SCHEMA public TO audittrail_tenant_lookup_owner;
GRANT SELECT (id, is_active, atlassian_installation_id, atlassian_cloud_id)
    ON public.organizations TO audittrail_tenant_lookup_owner;

-- 2. Narrow SELECT-Only RLS Policy for audittrail_tenant_lookup_owner
DROP POLICY IF EXISTS tenant_lookup_owner_exact_select ON public.organizations;
CREATE POLICY tenant_lookup_owner_exact_select ON public.organizations
    FOR SELECT
    TO audittrail_tenant_lookup_owner
    USING (
        (
            NULLIF(pg_catalog.current_setting('app.lookup_installation_id', true), '') IS NOT NULL
            AND NULLIF(pg_catalog.current_setting('app.lookup_cloud_id', true), '') IS NOT NULL
            AND atlassian_installation_id = NULLIF(pg_catalog.current_setting('app.lookup_installation_id', true), '')
            AND atlassian_cloud_id = NULLIF(pg_catalog.current_setting('app.lookup_cloud_id', true), '')
        )
        OR (
            NULLIF(pg_catalog.current_setting('app.lookup_installation_id', true), '') IS NOT NULL
            AND NULLIF(pg_catalog.current_setting('app.lookup_cloud_id', true), '') IS NULL
            AND atlassian_installation_id = NULLIF(pg_catalog.current_setting('app.lookup_installation_id', true), '')
        )
        OR (
            NULLIF(pg_catalog.current_setting('app.lookup_installation_id', true), '') IS NULL
            AND NULLIF(pg_catalog.current_setting('app.lookup_cloud_id', true), '') IS NOT NULL
            AND atlassian_cloud_id = NULLIF(pg_catalog.current_setting('app.lookup_cloud_id', true), '')
        )
    );

-- 3. Narrowly Scoped SECURITY DEFINER Lookup Function
DROP FUNCTION IF EXISTS public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT);
CREATE FUNCTION public.fn_auth_lookup_organization_by_atlassian(
    p_installation_id TEXT,
    p_cloud_id TEXT DEFAULT NULL
)
RETURNS TABLE (
    organization_id UUID,
    is_active BOOLEAN
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_installation_id TEXT;
    v_cloud_id TEXT;
BEGIN
    v_installation_id := NULLIF(pg_catalog.btrim(p_installation_id), '');
    v_cloud_id := NULLIF(pg_catalog.btrim(p_cloud_id), '');

    IF v_installation_id IS NULL AND v_cloud_id IS NULL THEN
        RETURN;
    END IF;

    PERFORM pg_catalog.set_config('app.lookup_installation_id', COALESCE(v_installation_id, ''), true);
    PERFORM pg_catalog.set_config('app.lookup_cloud_id', COALESCE(v_cloud_id, ''), true);

    BEGIN
        IF v_installation_id IS NOT NULL AND v_cloud_id IS NOT NULL THEN
            RETURN QUERY
            SELECT o.id AS organization_id, o.is_active
            FROM public.organizations o
            WHERE o.atlassian_installation_id = v_installation_id
              AND o.atlassian_cloud_id = v_cloud_id
            LIMIT 1;
        ELSIF v_installation_id IS NOT NULL THEN
            RETURN QUERY
            SELECT o.id AS organization_id, o.is_active
            FROM public.organizations o
            WHERE o.atlassian_installation_id = v_installation_id
            LIMIT 1;
        ELSE
            RETURN QUERY
            SELECT o.id AS organization_id, o.is_active
            FROM public.organizations o
            WHERE o.atlassian_cloud_id = v_cloud_id
            LIMIT 1;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        PERFORM pg_catalog.set_config('app.lookup_installation_id', '', true);
        PERFORM pg_catalog.set_config('app.lookup_cloud_id', '', true);
        RAISE;
    END;

    PERFORM pg_catalog.set_config('app.lookup_installation_id', '', true);
    PERFORM pg_catalog.set_config('app.lookup_cloud_id', '', true);
END;
$$;

-- 4. Least-Privilege Execution Grants (must run while CURRENT_USER owns the function)
REVOKE ALL ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) TO audittrail_app;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
        REVOKE ALL ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) FROM audittrail_readonly_auditor;
    END IF;
END $$;

-- Transfer ownership cleanly (temporary SET OPTION + CREATE on public required in PG 18.7)
GRANT audittrail_tenant_lookup_owner TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
GRANT CREATE ON SCHEMA public TO audittrail_tenant_lookup_owner;
ALTER FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT)
    OWNER TO audittrail_tenant_lookup_owner;
REVOKE CREATE ON SCHEMA public FROM audittrail_tenant_lookup_owner;
REVOKE SET OPTION FOR audittrail_tenant_lookup_owner FROM CURRENT_USER;

DO $$
BEGIN
    IF pg_catalog.has_schema_privilege('audittrail_tenant_lookup_owner', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_tenant_lookup_owner retained CREATE on schema public';
    END IF;
    IF pg_catalog.pg_has_role(CURRENT_USER, 'audittrail_tenant_lookup_owner', 'SET')
       OR pg_catalog.pg_has_role(CURRENT_USER, 'audittrail_tenant_lookup_owner', 'USAGE') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: Executing role % retained SET or USAGE on audittrail_tenant_lookup_owner', CURRENT_USER;
    END IF;
END $$;

COMMIT;

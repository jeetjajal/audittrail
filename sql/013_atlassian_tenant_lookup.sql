-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 013: SECURE ATLASSIAN TENANT LOOKUP (FORCE RLS SAFE)
-- Version: 1.1.0 (Hardened Least-Privilege Ownership)
-- Target PostgreSQL: 18.6
-- Security:
--   - Preserves ENABLE + FORCE ROW LEVEL SECURITY on public.organizations
--   - Creates dedicated NOLOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB,
--     NOCREATEROLE, NOREPLICATION, BYPASSRLS owner role:
--       audittrail_tenant_lookup_owner
--   - Grants audittrail_tenant_lookup_owner ONLY:
--       USAGE ON SCHEMA public
--       SELECT (id, is_active, atlassian_installation_id, atlassian_cloud_id)
--         ON public.organizations
--   - Temporarily grants CREATE ON SCHEMA public only for ALTER FUNCTION OWNER TO,
--     then immediately revokes CREATE ON SCHEMA public
--   - Adds narrowly scoped SECURITY DEFINER pre-context lookup function:
--       public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT)
--     owned by audittrail_tenant_lookup_owner
--   - Fixed search_path = pg_catalog, pg_temp; all objects schema-qualified
--   - Revokes EXECUTE from PUBLIC; grants EXECUTE only to audittrail_app
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. FAIL-CLOSED PREFLIGHT CHECKS & DEDICATED OWNER ROLE SETUP
-- ============================================================================
DO $$
DECLARE
    v_org_rel RECORD;
    v_exec_priv RECORD;
    v_app_role RECORD;
    v_owner_role RECORD;
    v_public_create BOOLEAN := FALSE;
    v_member_count INTEGER := 0;
BEGIN
    SELECT c.relrowsecurity, c.relforcerowsecurity
    INTO v_org_rel
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'organizations'
      AND c.relkind = 'r';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Table public.organizations does not exist';
    END IF;

    IF NOT v_org_rel.relrowsecurity OR NOT v_org_rel.relforcerowsecurity THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: public.organizations must have ENABLE and FORCE ROW LEVEL SECURITY';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
        WHERE n.nspname = 'public'
          AND a.grantee = 0
          AND a.privilege_type = 'CREATE'
    ) INTO v_public_create;

    IF v_public_create THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: PUBLIC holds CREATE privilege on schema public';
    END IF;

    SELECT r.rolsuper, r.rolbypassrls
    INTO v_exec_priv
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = CURRENT_USER;

    IF NOT FOUND OR (NOT v_exec_priv.rolsuper AND NOT v_exec_priv.rolbypassrls) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Executing role % must hold SUPERUSER or BYPASSRLS', CURRENT_USER;
    END IF;

    SELECT r.rolsuper, r.rolbypassrls
    INTO v_app_role
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'audittrail_app';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Runtime role audittrail_app does not exist';
    END IF;

    IF v_app_role.rolsuper OR v_app_role.rolbypassrls THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Runtime role audittrail_app must not hold SUPERUSER or BYPASSRLS';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'fn_auth_lookup_organization_by_atlassian'
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Function public.fn_auth_lookup_organization_by_atlassian already exists';
    END IF;

    SELECT r.oid, r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls
    INTO v_owner_role
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'audittrail_tenant_lookup_owner';

    IF NOT FOUND THEN
        IF NOT v_exec_priv.rolsuper THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Creating audittrail_tenant_lookup_owner with BYPASSRLS requires SUPERUSER';
        END IF;

        CREATE ROLE audittrail_tenant_lookup_owner
            NOLOGIN
            NOINHERIT
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOREPLICATION
            BYPASSRLS;
    ELSE
        IF v_owner_role.rolcanlogin
           OR v_owner_role.rolinherit
           OR v_owner_role.rolsuper
           OR v_owner_role.rolcreatedb
           OR v_owner_role.rolcreaterole
           OR v_owner_role.rolreplication
           OR NOT v_owner_role.rolbypassrls THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Existing role audittrail_tenant_lookup_owner has unexpected attributes';
        END IF;

        SELECT COUNT(*)::int
        INTO v_member_count
        FROM pg_catalog.pg_auth_members m
        WHERE m.roleid = v_owner_role.oid OR m.member = v_owner_role.oid;

        IF v_member_count > 0 THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: audittrail_tenant_lookup_owner must have zero role memberships';
        END IF;
    END IF;
END $$;

-- ============================================================================
-- 2. MINIMAL SCHEMA & COLUMN-LEVEL SELECT GRANTS FOR DEDICATED OWNER ROLE
-- ============================================================================
GRANT USAGE ON SCHEMA public TO audittrail_tenant_lookup_owner;
GRANT SELECT (id, is_active, atlassian_installation_id, atlassian_cloud_id)
    ON public.organizations TO audittrail_tenant_lookup_owner;

-- ============================================================================
-- 3. NARROWLY SCOPED SECURITY DEFINER PRE-CONTEXT TENANT LOOKUP
-- ============================================================================
CREATE FUNCTION public.fn_auth_lookup_organization_by_atlassian(
    p_installation_id TEXT,
    p_cloud_id TEXT DEFAULT NULL
)
RETURNS TABLE (
    organization_id UUID,
    is_active BOOLEAN
)
LANGUAGE plpgsql
STABLE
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

    -- When both identifiers are supplied, require both to match the same
    -- organization row so conflicting installation/cloud claims fail closed.
    IF v_installation_id IS NOT NULL AND v_cloud_id IS NOT NULL THEN
        RETURN QUERY
        SELECT o.id AS organization_id, o.is_active
        FROM public.organizations o
        WHERE o.atlassian_installation_id = v_installation_id
          AND o.atlassian_cloud_id = v_cloud_id
        LIMIT 1;
        RETURN;
    END IF;

    IF v_installation_id IS NOT NULL THEN
        RETURN QUERY
        SELECT o.id AS organization_id, o.is_active
        FROM public.organizations o
        WHERE o.atlassian_installation_id = v_installation_id
        LIMIT 1;
        RETURN;
    END IF;

    RETURN QUERY
    SELECT o.id AS organization_id, o.is_active
    FROM public.organizations o
    WHERE o.atlassian_cloud_id = v_cloud_id
    LIMIT 1;
END;
$$;

-- Temporarily grant CREATE on schema public solely for ownership transfer, then revoke immediately
GRANT CREATE ON SCHEMA public TO audittrail_tenant_lookup_owner;
ALTER FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT)
    OWNER TO audittrail_tenant_lookup_owner;
REVOKE CREATE ON SCHEMA public FROM audittrail_tenant_lookup_owner;

-- ============================================================================
-- 4. LEAST-PRIVILEGE EXECUTION GRANTS
-- ============================================================================
REVOKE ALL ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) TO audittrail_app;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
        REVOKE ALL ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) FROM audittrail_readonly_auditor;
    END IF;
END $$;

-- ============================================================================
-- 5. POST-MIGRATION EFFECTIVE PRIVILEGE & OWNERSHIP AUDIT
-- ============================================================================
DO $$
DECLARE
    v_fn RECORD;
    v_owner RECORD;
    v_public_exec BOOLEAN := FALSE;
BEGIN
    SELECT r.rolname AS owner_name, p.prosecdef, p.proconfig, p.proacl
    INTO v_fn
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
    WHERE n.nspname = 'public'
      AND p.proname = 'fn_auth_lookup_organization_by_atlassian';

    IF NOT FOUND OR v_fn.owner_name <> 'audittrail_tenant_lookup_owner' OR NOT v_fn.prosecdef THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: Function ownership or SECURITY DEFINER check failed';
    END IF;

    IF v_fn.proconfig IS NULL OR NOT ('search_path=pg_catalog, pg_temp' = ANY(v_fn.proconfig)) THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: Function search_path must be fixed to pg_catalog, pg_temp';
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.aclexplode(v_fn.proacl) a
        WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    ) INTO v_public_exec;

    IF v_public_exec THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: PUBLIC must not hold EXECUTE on fn_auth_lookup_organization_by_atlassian';
    END IF;

    SELECT r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls
    INTO v_owner
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'audittrail_tenant_lookup_owner';

    IF v_owner.rolcanlogin
       OR v_owner.rolinherit
       OR v_owner.rolsuper
       OR v_owner.rolcreatedb
       OR v_owner.rolcreaterole
       OR v_owner.rolreplication
       OR NOT v_owner.rolbypassrls THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_tenant_lookup_owner attributes violated least privilege';
    END IF;

    IF pg_catalog.has_schema_privilege('audittrail_tenant_lookup_owner', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_tenant_lookup_owner retains CREATE on schema public';
    END IF;

    IF pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'name', 'SELECT')
       OR pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'slug', 'SELECT')
       OR pg_catalog.has_table_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, MAINTAIN') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_tenant_lookup_owner holds excessive privileges on public.organizations';
    END IF;

    IF NOT pg_catalog.has_function_privilege('audittrail_app', 'public.fn_auth_lookup_organization_by_atlassian(text, text)', 'EXECUTE') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app missing EXECUTE on fn_auth_lookup_organization_by_atlassian';
    END IF;
END $$;

COMMIT;

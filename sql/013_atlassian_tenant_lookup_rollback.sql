-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 013 ROLLBACK: SECURE ATLASSIAN TENANT LOOKUP
-- Version: 1.1.0
-- Scope:
--   1. Revokes application/PUBLIC EXECUTE and drops ONLY
--      public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT).
--   2. Revokes audittrail_tenant_lookup_owner privileges on public.organizations
--      and schema public.
--   3. Drops audittrail_tenant_lookup_owner ONLY if it has zero remaining
--      dependencies (pg_shdepend) and zero role memberships (pg_auth_members);
--      fails safely if unexpected dependencies exist.
--   4. Preserves all tables, RLS policies, FORCE RLS settings, pre-existing
--      roles, and earlier authentication functions.
-- ============================================================================

BEGIN;

DO $$
DECLARE
    v_role_oid OID;
    v_dep_count INTEGER := 0;
    v_member_count INTEGER := 0;
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'fn_auth_lookup_organization_by_atlassian'
    ) THEN
        REVOKE ALL ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) FROM PUBLIC;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_app') THEN
            REVOKE ALL ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) FROM audittrail_app;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
            REVOKE ALL ON FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT) FROM audittrail_readonly_auditor;
        END IF;
        DROP FUNCTION public.fn_auth_lookup_organization_by_atlassian(TEXT, TEXT);
    END IF;

    SELECT r.oid
    INTO v_role_oid
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'audittrail_tenant_lookup_owner';

    IF FOUND THEN
        IF pg_catalog.to_regclass('public.organizations') IS NOT NULL THEN
            REVOKE ALL ON public.organizations FROM audittrail_tenant_lookup_owner;
        END IF;
        REVOKE CREATE, USAGE ON SCHEMA public FROM audittrail_tenant_lookup_owner;

        SELECT COUNT(*)::int
        INTO v_dep_count
        FROM pg_catalog.pg_shdepend d
        WHERE d.refobjid = v_role_oid;

        SELECT COUNT(*)::int
        INTO v_member_count
        FROM pg_catalog.pg_auth_members m
        WHERE m.roleid = v_role_oid OR m.member = v_role_oid;

        IF v_dep_count > 0 OR v_member_count > 0 THEN
            RAISE EXCEPTION 'ROLLBACK_BLOCKED: Role audittrail_tenant_lookup_owner still has % shared dependencies and % memberships; refusing unsafe DROP ROLE',
                v_dep_count, v_member_count;
        END IF;

        DROP ROLE audittrail_tenant_lookup_owner;
    END IF;
END $$;

COMMIT;

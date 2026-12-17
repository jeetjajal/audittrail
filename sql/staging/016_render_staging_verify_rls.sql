-- ============================================================================
-- AUDITTRAIL AI — RENDER STAGING RLS & OPTION A VERIFICATION SUITE
-- Target Database: audittrail_staging ONLY
-- Safety: Wrapped in BEGIN ... ROLLBACK so zero synthetic test rows persist
-- ============================================================================

BEGIN;

DO $$
DECLARE
    v_org_a UUID := '11111111-1111-4111-8111-111111111111';
    v_org_b UUID := '22222222-2222-4222-8222-222222222222';
    v_cnt INTEGER;
    v_res RECORD;
BEGIN
    IF pg_catalog.current_database() <> 'audittrail_staging' THEN
        RAISE EXCEPTION 'ABORT: Refusing to run verification on database %', pg_catalog.current_database();
    END IF;

    -- 1. Verify role privilege boundaries (NOSUPERUSER, NOBYPASSRLS)
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles
        WHERE rolname IN ('audittrail_app', 'audittrail_readonly_auditor', 'audittrail_tenant_lookup_owner')
          AND (rolsuper OR rolbypassrls)
    ) THEN
        RAISE EXCEPTION 'VERIFY_FAILED: Runtime/auditor/lookup-owner roles must be NOSUPERUSER NOBYPASSRLS';
    END IF;

    -- 2. Insert two synthetic organizations via audittrail_app with matching tenant GUCs
    SET LOCAL ROLE audittrail_app;
    PERFORM pg_catalog.set_config('app.current_organization_id', v_org_a::TEXT, true);
    INSERT INTO public.organizations (id, name, slug, atlassian_installation_id, atlassian_cloud_id, is_active)
    VALUES (v_org_a, 'Staging Verify Org A', 'staging-verify-org-a', 'inst-verify-a', 'cloud-verify-a', TRUE);

    PERFORM pg_catalog.set_config('app.current_organization_id', v_org_b::TEXT, true);
    INSERT INTO public.organizations (id, name, slug, atlassian_installation_id, atlassian_cloud_id, is_active)
    VALUES (v_org_b, 'Staging Verify Org B', 'staging-verify-org-b', 'inst-verify-b', 'cloud-verify-b', FALSE);

    -- 3. Negative Test: audittrail_app without app.current_organization_id sees 0 rows
    PERFORM pg_catalog.set_config('app.current_organization_id', '', true);
    SELECT COUNT(*) INTO v_cnt FROM public.organizations;
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'VERIFY_FAILED: audittrail_app enumerated % organizations without tenant context', v_cnt;
    END IF;

    -- 4. Positive & Negative Tests: fn_auth_lookup_organization_by_atlassian
    SELECT * INTO v_res FROM public.fn_auth_lookup_organization_by_atlassian('inst-verify-a', 'cloud-verify-a');
    IF v_res.organization_id <> v_org_a OR v_res.is_active IS NOT TRUE THEN
        RAISE EXCEPTION 'VERIFY_FAILED: Expected Org A active match';
    END IF;

    SELECT * INTO v_res FROM public.fn_auth_lookup_organization_by_atlassian('inst-verify-b', 'cloud-verify-b');
    IF v_res.organization_id <> v_org_b OR v_res.is_active IS NOT FALSE THEN
        RAISE EXCEPTION 'VERIFY_FAILED: Expected Org B inactive flag preserved';
    END IF;

    SELECT COUNT(*) INTO v_cnt FROM public.fn_auth_lookup_organization_by_atlassian('inst-unknown', 'cloud-unknown');
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'VERIFY_FAILED: Unknown Atlassian identifiers returned a row';
    END IF;

    -- 5. Negative Test: Conflicting installation_id + cloud_id fails closed (0 rows)
    SELECT COUNT(*) INTO v_cnt FROM public.fn_auth_lookup_organization_by_atlassian('inst-verify-a', 'cloud-verify-b');
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'VERIFY_FAILED: Conflicting installation/cloud claims returned a row';
    END IF;

    -- 6. Positive/Negative Test: Tenant isolation on organizations under FORCE RLS
    PERFORM pg_catalog.set_config('app.current_organization_id', v_org_a::TEXT, true);
    SELECT COUNT(*) INTO v_cnt FROM public.organizations;
    IF v_cnt <> 1 THEN
        RAISE EXCEPTION 'VERIFY_FAILED: Expected 1 organization row for Org A, got %', v_cnt;
    END IF;

    -- 7. Negative Privilege Checks: owner column scope & auditor EXECUTE revocation
    RESET ROLE;
    IF pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'name', 'SELECT')
       OR pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'slug', 'SELECT') THEN
        RAISE EXCEPTION 'VERIFY_FAILED: audittrail_tenant_lookup_owner can SELECT sensitive organization columns';
    END IF;

    IF pg_catalog.has_function_privilege('audittrail_readonly_auditor', 'public.fn_auth_lookup_organization_by_atlassian(text, text)', 'EXECUTE') THEN
        RAISE EXCEPTION 'VERIFY_FAILED: audittrail_readonly_auditor unexpectedly holds EXECUTE on lookup function';
    END IF;

    -- 8. Negative Test: Direct SELECT as audittrail_tenant_lookup_owner without GUCs sees 0 rows
    SET LOCAL ROLE audittrail_tenant_lookup_owner;
    PERFORM pg_catalog.set_config('app.lookup_installation_id', '', true);
    PERFORM pg_catalog.set_config('app.lookup_cloud_id', '', true);
    SELECT COUNT(*) INTO v_cnt FROM public.organizations;
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'VERIFY_FAILED: audittrail_tenant_lookup_owner saw % rows without lookup GUCs', v_cnt;
    END IF;

    RESET ROLE;
    RAISE NOTICE 'VERIFY_PASSED: All Render staging Option A & RLS isolation checks passed';
END $$;

ROLLBACK;

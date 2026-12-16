-- ============================================================================
-- AUDITTRAIL AI — ROLLBACK 011: DURABLE TRANSACTIONAL EMAIL OUTBOX
-- Version: 2.2.5
-- Target: PostgreSQL 18.6
--
-- DATA-LOSS WARNING:
--   Executing this script PERMANENTLY DESTROYS table public.email_outbox and
--   ALL queued (PENDING), in-flight (PROCESSING), SENT, and FAILED email
--   delivery records, provider message IDs, and retry/error audit metadata.
--
-- PRE-ROLLBACK BACKUP / EXPORT CHECKLIST:
--   1. Stop all application backend / EmailOutboxService workers so no worker
--      claims or writes to email_outbox during export and rollback.
--   2. Take a full pre-rollback database dump:
--        pg_dump --format=custom --file=pre_rollback_011.dump "$DATABASE_URL"
--   3. Export pending/in-flight/historical outbox metadata for incident triage:
--        pg_dump --table=public.email_outbox --file=email_outbox_backup.sql "$DATABASE_URL"
--   4. Verify no un-dispatched verification or password-reset jobs require
--      manual resend or user notification after rollback.
--   5. Restricted-migrator mode membership note:
--      Migration 011 preflight guarantees `audittrail_outbox_router` had no
--      pre-existing direct schema `public` grants before 011 ran. Rollback
--      revokes ONLY the known temporary Model B membership:
--        REVOKE audittrail_outbox_router FROM audittrail_migrator;
--      Unrelated DBA or operational role memberships are never modified; if any
--      unrelated membership or pg_shdepend reference remains, DROP ROLE is skipped
--      with a warning for manual DBA inspection.
-- ============================================================================

BEGIN;

-- 1. Revoke EXECUTE grants and drop routing function safely
DO $$
BEGIN
    IF pg_catalog.to_regprocedure('public.fn_email_outbox_list_due_tenants(integer, integer)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION public.fn_email_outbox_list_due_tenants(INTEGER, INTEGER)
            FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;
        DROP FUNCTION public.fn_email_outbox_list_due_tenants(INTEGER, INTEGER);
    END IF;
END $$;

-- 2. Drop cross-table routing policy and column-level grants on public.organizations
DO $$
BEGIN
    IF pg_catalog.to_regclass('public.organizations') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_policies
            WHERE schemaname = 'public'
              AND tablename = 'organizations'
              AND policyname = 'outbox_router_active_org_select'
        ) THEN
            DROP POLICY outbox_router_active_org_select ON public.organizations;
        END IF;

        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_outbox_router') THEN
            REVOKE SELECT (id, is_active)
            ON public.organizations
            FROM audittrail_outbox_router;
        END IF;
    END IF;
END $$;

-- 3. Drop triggers, policies, grants, and table only when public.email_outbox exists
DO $$
BEGIN
    IF pg_catalog.to_regclass('public.email_outbox') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_email_outbox_updated_at ON public.email_outbox;

        DROP POLICY IF EXISTS outbox_router_due_select ON public.email_outbox;
        DROP POLICY IF EXISTS email_outbox_delete_terminal_only ON public.email_outbox;
        DROP POLICY IF EXISTS tenant_isolation_policy ON public.email_outbox;

        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_outbox_router') THEN
            REVOKE ALL ON public.email_outbox FROM audittrail_outbox_router;
        END IF;
        REVOKE ALL ON public.email_outbox FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

        DROP TABLE public.email_outbox;
    END IF;
END $$;

-- 4. Remove migration-created schema privileges and safe memberships; drop role if unreferenced
DO $$
DECLARE
    v_router_oid OID;
    v_dep_count INTEGER := 0;
    v_member_count INTEGER := 0;
BEGIN
    SELECT oid INTO v_router_oid
    FROM pg_catalog.pg_roles
    WHERE rolname = 'audittrail_outbox_router';

    IF v_router_oid IS NOT NULL THEN
        -- Revoke ONLY explicit direct schema `public` privileges held by audittrail_outbox_router
        -- (Preflight 1e guaranteed none existed prior to Migration 011). Never modifies PUBLIC.
        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_namespace n
            CROSS JOIN LATERAL pg_catalog.aclexplode(
                COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
            ) a
            WHERE n.nspname = 'public'
              AND a.grantee = v_router_oid
              AND a.privilege_type = 'CREATE'
        ) THEN
            BEGIN
                REVOKE CREATE ON SCHEMA public FROM audittrail_outbox_router;
            EXCEPTION WHEN insufficient_privilege THEN
                RAISE WARNING 'ROLLBACK_WARNING: Unable to revoke CREATE ON SCHEMA public FROM audittrail_outbox_router due to insufficient privilege; DBA must inspect manually';
            END;
        END IF;

        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_namespace n
            CROSS JOIN LATERAL pg_catalog.aclexplode(
                COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
            ) a
            WHERE n.nspname = 'public'
              AND a.grantee = v_router_oid
              AND a.privilege_type = 'USAGE'
        ) THEN
            BEGIN
                REVOKE USAGE ON SCHEMA public FROM audittrail_outbox_router;
            EXCEPTION WHEN insufficient_privilege THEN
                RAISE WARNING 'ROLLBACK_WARNING: Unable to revoke explicit USAGE ON SCHEMA public FROM audittrail_outbox_router due to insufficient privilege; DBA must inspect manually';
            END;
        END IF;

        -- Remove ONLY known temporary Model B membership (audittrail_outbox_router -> audittrail_migrator)
        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_auth_members m
            JOIN pg_catalog.pg_roles r ON r.oid = m.member
            WHERE m.roleid = v_router_oid
              AND r.rolname = 'audittrail_migrator'
        ) THEN
            BEGIN
                REVOKE audittrail_outbox_router FROM audittrail_migrator;
            EXCEPTION WHEN insufficient_privilege THEN
                RAISE WARNING 'ROLLBACK_WARNING: Unable to revoke membership in audittrail_outbox_router from audittrail_migrator due to insufficient privilege; DBA must run: REVOKE audittrail_outbox_router FROM audittrail_migrator;';
            END;
        END IF;

        -- Check remaining cluster-wide object dependencies AND any remaining role memberships
        -- before attempting DROP ROLE so unrelated memberships/objects are never silently removed.
        SELECT pg_catalog.count(*) INTO v_dep_count
        FROM pg_catalog.pg_shdepend d
        WHERE d.refobjid = v_router_oid;

        SELECT pg_catalog.count(*) INTO v_member_count
        FROM pg_catalog.pg_auth_members m
        WHERE m.roleid = v_router_oid
           OR m.member = v_router_oid;

        IF v_dep_count > 0 THEN
            RAISE WARNING 'ROLLBACK_WARNING: Role audittrail_outbox_router still has % object dependency(ies) in pg_shdepend; skipping DROP ROLE to preserve unrelated objects', v_dep_count;
        ELSIF v_member_count > 0 THEN
            RAISE WARNING 'ROLLBACK_WARNING: Role audittrail_outbox_router still has % remaining role membership record(s) in pg_auth_members; skipping DROP ROLE to avoid deleting unrelated memberships', v_member_count;
        ELSE
            BEGIN
                DROP ROLE audittrail_outbox_router;
            EXCEPTION
                WHEN insufficient_privilege THEN
                    RAISE WARNING 'ROLLBACK_WARNING: Current role lacks CREATEROLE/privilege to DROP ROLE audittrail_outbox_router; DBA must drop role manually after verifying dependencies';
                WHEN dependent_objects_still_exist THEN
                    RAISE WARNING 'ROLLBACK_WARNING: Remaining database dependencies prevent dropping audittrail_outbox_router; inspect pg_shdepend manually';
            END;
        END IF;
    END IF;
END $$;

COMMIT;

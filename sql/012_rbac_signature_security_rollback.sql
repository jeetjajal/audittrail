-- ============================================================================
-- AUDITTRAIL AI — ROLLBACK 012: CANONICAL RBAC CATALOG & SIGNATURE CHALLENGES
-- Version: 1.2.4 (Consistent with Migration 012 v1.2.4)
-- Target: PostgreSQL 18.6
--
-- NON-DESTRUCTIVE PROVENANCE-VERIFIED SAFETY POLICY:
--   1. Electronic signature integrity (`public.electronic_signatures`):
--      Refuses rollback (`ROLLBACK_BLOCKED`) if any row uses `PASSWORD_STEP_UP`
--      or references a step-up challenge (`reauth_challenge_id IS NOT NULL`).
--   2. Issued challenge audit retention (`public.signature_reauth_challenges`):
--      Refuses rollback (`ROLLBACK_BLOCKED`) if ANY row exists in
--      `public.signature_reauth_challenges` (ACTIVE, CONSUMED, REVOKED, or
--      EXPIRED), preventing silent destruction of security/re-auth evidence.
--   3. Exact provenance verification (`public.migration_012_provenance`, SEC-012-08):
--      Rollback NEVER guesses which `role_permissions` or `permissions` rows
--      were created by Migration 012. If `public.migration_012_provenance` is
--      missing while Migration 012 artifacts exist, OR if a tracked
--      `role_permissions.created_at` timestamp differs from provenance, rollback
--      aborts fail-closed (`ROLLBACK_BLOCKED`). Pre-existing/custom mappings
--      are NEVER deleted.
--   4. Intentionally Irreversible Hardening Documented (SEC-012-11 & SEC-012-14):
--      - `REVOKE ALL ON public.permissions FROM PUBLIC` and `REVOKE INSERT,
--        UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN` from runtime/auditor
--        roles, plus `REVOKE ALL ON public.electronic_signatures FROM PUBLIC` and
--        `REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN` from
--        runtime/auditor roles are NOT reverted blindly to insecure defaults.
--      - If any custom `role_permissions` row still references Migration 012
--        permissions, those permissions, `permissions.scope`/`created_at`, and
--        `public.migration_012_provenance` are retained with an explicit warning.
-- ============================================================================

BEGIN;

-- 0. Verify DBA executing role holds SUPERUSER or BYPASSRLS so FORCE RLS cannot hide evidence/references
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = CURRENT_USER
          AND (r.rolsuper OR r.rolbypassrls)
    ) THEN
        RAISE EXCEPTION 'ROLLBACK_BLOCKED: Executing role % must hold SUPERUSER or BYPASSRLS so FORCE RLS cannot mask tenant evidence or custom references', CURRENT_USER;
    END IF;
END $$;

-- 1. Refuse rollback if electronic_signatures depends on Migration 012 step-up data
DO $$
DECLARE
    v_has_stepup_sigs BOOLEAN := FALSE;
BEGIN
    IF pg_catalog.to_regclass('public.electronic_signatures') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'electronic_signatures'
              AND column_name = 'reauth_challenge_id'
        ) THEN
            EXECUTE 'SELECT EXISTS (
                SELECT 1 FROM public.electronic_signatures
                WHERE reauth_challenge_id IS NOT NULL
                   OR reauth_mechanism = ''PASSWORD_STEP_UP''
            )' INTO v_has_stepup_sigs;

            IF v_has_stepup_sigs THEN
                RAISE EXCEPTION 'ROLLBACK_BLOCKED: public.electronic_signatures contains rows linked to Migration 012 challenges or PASSWORD_STEP_UP; refusing destructive rollback';
            END IF;
        END IF;
    END IF;
END $$;

-- 2. Refuse rollback if ANY issued challenge record exists in public.signature_reauth_challenges
DO $$
DECLARE
    v_challenge_count BIGINT := 0;
BEGIN
    IF pg_catalog.to_regclass('public.signature_reauth_challenges') IS NOT NULL THEN
        EXECUTE 'SELECT pg_catalog.count(*) FROM public.signature_reauth_challenges' INTO v_challenge_count;
        IF v_challenge_count > 0 THEN
            RAISE EXCEPTION 'ROLLBACK_BLOCKED: public.signature_reauth_challenges contains % issued challenge record(s); refusing destructive drop of security/audit evidence', v_challenge_count;
        END IF;
    END IF;
END $$;

-- 3. SEC-012-08: Verify Migration 012 provenance table exists and timestamps are unambiguous BEFORE any RBAC deletion
DO $$
DECLARE
    v_has_012_artifacts BOOLEAN := FALSE;
    v_mismatch RECORD;
BEGIN
    v_has_012_artifacts :=
        pg_catalog.to_regclass('public.signature_reauth_challenges') IS NOT NULL
        OR EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'permissions'
              AND column_name = 'scope'
        );

    IF v_has_012_artifacts AND pg_catalog.to_regclass('public.migration_012_provenance') IS NULL THEN
        RAISE EXCEPTION 'ROLLBACK_BLOCKED: Safe provenance table public.migration_012_provenance is missing; refusing ambiguous deletion of role_permissions or permissions';
    END IF;

    IF pg_catalog.to_regclass('public.migration_012_provenance') IS NOT NULL
       AND pg_catalog.to_regclass('public.role_permissions') IS NOT NULL THEN
        FOR v_mismatch IN
            EXECUTE $sql$
                SELECT mp.organization_id, mp.role_id, mp.permission_id
                FROM public.migration_012_provenance mp
                JOIN public.role_permissions rp
                  ON rp.organization_id = mp.organization_id
                 AND rp.role_id = mp.role_id
                 AND rp.permission_id = mp.permission_id
                WHERE mp.artifact_kind = 'ROLE_PERMISSION'
                  AND rp.created_at IS DISTINCT FROM mp.original_created_at
            $sql$
        LOOP
            RAISE EXCEPTION 'ROLLBACK_BLOCKED: Ambiguous timestamp mismatch on role_permissions provenance (org=%, role=%, permission=%); refusing potentially unsafe deletion',
                v_mismatch.organization_id, v_mismatch.role_id, v_mismatch.permission_id;
        END LOOP;
    END IF;
END $$;

-- 4. Restore exact original SQL 005 CHECK constraint and remove Migration 012 signature triggers/link
DO $$
BEGIN
    IF pg_catalog.to_regclass('public.electronic_signatures') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_enforce_electronic_signature_immutability ON public.electronic_signatures;
        DROP TRIGGER IF EXISTS trg_enforce_electronic_signature_reauth ON public.electronic_signatures;

        ALTER TABLE public.electronic_signatures
            DROP CONSTRAINT IF EXISTS fk_signatures_reauth_challenge,
            DROP CONSTRAINT IF EXISTS uq_electronic_signatures_reauth_challenge,
            DROP CONSTRAINT IF EXISTS chk_electronic_signatures_stepup_requires_challenge,
            DROP CONSTRAINT IF EXISTS chk_electronic_signatures_reauth_mechanism,
            DROP COLUMN IF EXISTS reauth_challenge_id;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_catalog.pg_constraint c
            JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
            JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
            WHERE n.nspname = 'public'
              AND t.relname = 'electronic_signatures'
              AND c.contype = 'c'
              AND c.conname = 'electronic_signatures_reauth_mechanism_check'
        ) THEN
            ALTER TABLE public.electronic_signatures
                ADD CONSTRAINT electronic_signatures_reauth_mechanism_check CHECK (
                    reauth_mechanism IN ('MFA_TOTP', 'FIDO2_PASSKEY', 'ATLASSIAN_REAUTH_JWT')
                );
        END IF;
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_electronic_signature_immutability()') IS NOT NULL THEN
        DROP FUNCTION public.fn_enforce_electronic_signature_immutability();
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_electronic_signature_reauth()') IS NOT NULL THEN
        DROP FUNCTION public.fn_enforce_electronic_signature_reauth();
    END IF;
END $$;

-- 5. Drop empty signature_reauth_challenges table, triggers, guard functions, policies, and grants
DO $$
BEGIN
    IF pg_catalog.to_regclass('public.signature_reauth_challenges') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_02_sig_reauth_updated_at ON public.signature_reauth_challenges;
        DROP TRIGGER IF EXISTS trg_01_sig_reauth_immutability ON public.signature_reauth_challenges;
        DROP TRIGGER IF EXISTS trg_01_sig_reauth_insert_guard ON public.signature_reauth_challenges;
        DROP POLICY IF EXISTS tenant_isolation_policy ON public.signature_reauth_challenges;
        REVOKE ALL ON public.signature_reauth_challenges FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;
        DROP TABLE public.signature_reauth_challenges;
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_sig_reauth_immutability()') IS NOT NULL THEN
        DROP FUNCTION public.fn_enforce_sig_reauth_immutability();
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_sig_reauth_insert()') IS NOT NULL THEN
        DROP FUNCTION public.fn_enforce_sig_reauth_insert();
    END IF;
END $$;

-- 6. Remove scope trigger and perform provenance-strict RBAC cleanup (SEC-012-08)
DO $$
DECLARE
    v_org RECORD;
    v_remaining_prov INTEGER := 0;
    v_system_perms_left INTEGER := 0;
BEGIN
    IF pg_catalog.to_regclass('public.role_permissions') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_enforce_role_permission_scope ON public.role_permissions;
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_role_permission_scope()') IS NOT NULL THEN
        DROP FUNCTION public.fn_enforce_role_permission_scope();
    END IF;

    IF pg_catalog.to_regclass('public.migration_012_provenance') IS NOT NULL THEN
        IF pg_catalog.to_regclass('public.role_permissions') IS NOT NULL THEN
            FOR v_org IN
                EXECUTE 'SELECT DISTINCT organization_id FROM public.migration_012_provenance WHERE artifact_kind = ''ROLE_PERMISSION'''
            LOOP
                PERFORM pg_catalog.set_config('app.current_organization_id', v_org.organization_id::TEXT, true);

                EXECUTE $sql$
                    DELETE FROM public.role_permissions rp
                    USING public.migration_012_provenance mp
                    WHERE mp.artifact_kind = 'ROLE_PERMISSION'
                      AND mp.organization_id = $1
                      AND rp.organization_id = mp.organization_id
                      AND rp.role_id = mp.role_id
                      AND rp.permission_id = mp.permission_id
                      AND rp.created_at = mp.original_created_at
                $sql$ USING v_org.organization_id;

                EXECUTE $sql$
                    DELETE FROM public.migration_012_provenance mp
                    WHERE mp.artifact_kind = 'ROLE_PERMISSION'
                      AND mp.organization_id = $1
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.role_permissions rp
                          WHERE rp.organization_id = mp.organization_id
                            AND rp.role_id = mp.role_id
                            AND rp.permission_id = mp.permission_id
                      )
                $sql$ USING v_org.organization_id;
            END LOOP;
        END IF;

        IF pg_catalog.to_regclass('public.permissions') IS NOT NULL THEN
            EXECUTE $sql$
                DELETE FROM public.permissions p
                USING public.migration_012_provenance mp
                WHERE mp.artifact_kind = 'PERMISSION'
                  AND p.id = mp.permission_id
                  AND NOT EXISTS (
                      SELECT 1 FROM public.role_permissions rp WHERE rp.permission_id = p.id
                  )
            $sql$;

            EXECUTE $sql$
                DELETE FROM public.migration_012_provenance mp
                WHERE mp.artifact_kind = 'PERMISSION'
                  AND NOT EXISTS (
                      SELECT 1 FROM public.permissions p WHERE p.id = mp.permission_id
                  )
            $sql$;
        END IF;

        EXECUTE 'SELECT pg_catalog.count(*)::int FROM public.migration_012_provenance' INTO v_remaining_prov;

        IF pg_catalog.to_regclass('public.permissions') IS NOT NULL
           AND EXISTS (
               SELECT 1
               FROM information_schema.columns
               WHERE table_schema = 'public'
                 AND table_name = 'permissions'
                 AND column_name = 'scope'
           ) THEN
            EXECUTE 'SELECT pg_catalog.count(*)::int FROM public.permissions WHERE scope = ''SYSTEM'''
                INTO v_system_perms_left;
        END IF;

        IF v_remaining_prov = 0 AND v_system_perms_left = 0 THEN
            REVOKE ALL ON public.migration_012_provenance FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;
            DROP TABLE public.migration_012_provenance;

            IF pg_catalog.to_regclass('public.permissions') IS NOT NULL THEN
                ALTER TABLE public.permissions
                    DROP COLUMN IF EXISTS created_at,
                    DROP COLUMN IF EXISTS scope;
            END IF;
        ELSE
            RAISE WARNING 'ROLLBACK_NOTICE: Retained % provenance entry/entries and permissions.scope/created_at columns to preserve custom tenant role_permissions references', v_remaining_prov;
        END IF;
    END IF;
END $$;

COMMIT;

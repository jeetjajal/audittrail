-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 014: POSTGRESQL SECURITY HARDENING
-- Version: 1.2.0
-- Status: PREPARED / UNAPPLIED (Requires explicit DBA approval before execution)
--
-- Scope:
--   1. Enforce UTC-normalized timestamp formatting in public.fn_audit_chain_trigger()
--      and lock search_path = pg_catalog, pg_temp.
--   2. Revoke implicit PUBLIC privileges and unsafe TRIGGER/MAINTAIN/TRUNCATE grants
--      across public schema tables from runtime and auditor roles.
--   3. Add partial index on signature_reauth_challenges(expires_at) for active
--      challenge expiration hygiene.
--   4. Verify post-migration least-privilege invariants fail-closed.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. FAIL-CLOSED PREFLIGHT CHECKS
-- ============================================================================

DO $$
BEGIN
    IF pg_catalog.to_regclass('public.audit_events') IS NULL
       OR pg_catalog.to_regclass('public.audit_sequence_counters') IS NULL
       OR pg_catalog.to_regclass('public.signature_reauth_challenges') IS NULL
       OR pg_catalog.to_regprocedure('public.fn_audit_chain_trigger()') IS NULL
       OR pg_catalog.to_regprocedure('public.fn_canonical_json_text(jsonb)') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required tables or functions for Migration 014 are missing';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_app')
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required runtime/auditor roles do not exist';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_roles r
        WHERE r.rolname IN ('audittrail_app', 'audittrail_readonly_auditor')
          AND (r.rolsuper OR r.rolbypassrls)
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Runtime or auditor role unexpectedly holds SUPERUSER or BYPASSRLS';
    END IF;
END $$;

-- ============================================================================
-- 2. HARDEN fn_audit_chain_trigger() WITH EXPLICIT UTC TIMEZONE & SEARCH_PATH
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_audit_chain_trigger()
RETURNS TRIGGER AS $$
DECLARE
    v_seq BIGINT;
    v_prev_hash CHAR(64);
    v_canonical_before TEXT;
    v_canonical_after TEXT;
    v_payload TEXT;
BEGIN
    INSERT INTO public.audit_sequence_counters (organization_id, current_sequence, last_event_hash)
    VALUES (NEW.organization_id, 0, pg_catalog.repeat('0', 64))
    ON CONFLICT (organization_id) DO NOTHING;

    SELECT current_sequence, last_event_hash
    INTO v_seq, v_prev_hash
    FROM public.audit_sequence_counters
    WHERE organization_id = NEW.organization_id
    FOR UPDATE;

    v_seq := v_seq + 1;
    NEW.sequence_number := v_seq;
    NEW.previous_event_hash := v_prev_hash;

    IF NEW.created_at IS NULL THEN
        NEW.created_at := CURRENT_TIMESTAMP;
    END IF;

    v_canonical_before := COALESCE(public.fn_canonical_json_text(NEW.before_state), '{}');
    v_canonical_after := COALESCE(public.fn_canonical_json_text(NEW.after_state), '{}');

    v_payload := NEW.previous_event_hash || '|' ||
                 NEW.sequence_number::TEXT || '|' ||
                 NEW.organization_id::TEXT || '|' ||
                 NEW.entity_name || '|' ||
                 NEW.entity_id::TEXT || '|' ||
                 NEW.action || '|' ||
                 COALESCE(NEW.actor_id::TEXT, 'SYSTEM') || '|' ||
                 v_canonical_before || '|' ||
                 v_canonical_after || '|' ||
                 COALESCE(NEW.reason_for_change, '') || '|' ||
                 pg_catalog.to_char(NEW.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"');

    NEW.event_hash := pg_catalog.encode(
        pg_catalog.sha256(pg_catalog.convert_to(v_payload, 'UTF8')),
        'hex'
    );

    UPDATE public.audit_sequence_counters
    SET current_sequence = v_seq,
        last_event_hash = NEW.event_hash,
        updated_at = CURRENT_TIMESTAMP
    WHERE organization_id = NEW.organization_id;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

REVOKE ALL ON FUNCTION public.fn_audit_chain_trigger() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

-- Lock search_path on pure helper functions that reference no public tables
ALTER FUNCTION public.fn_set_updated_at() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION public.fn_canonical_json_text(jsonb) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION public.fn_prohibit_audit_mutation() SET search_path = pg_catalog, pg_temp;

-- Harden fn_init_tenant_audit_counter() with schema-qualified references & search_path
CREATE OR REPLACE FUNCTION public.fn_init_tenant_audit_counter()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO public.audit_sequence_counters (organization_id, current_sequence, last_event_hash)
    VALUES (NEW.id, 0, pg_catalog.repeat('0', 64))
    ON CONFLICT (organization_id) DO NOTHING;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp;

-- Harden Migration 010 SECURITY DEFINER lookup functions with pg_catalog, pg_temp search_path
CREATE OR REPLACE FUNCTION public.fn_auth_lookup_user_by_email(p_email TEXT)
RETURNS TABLE (
    organization_id UUID,
    user_id UUID,
    is_active BOOLEAN,
    email_verified_at TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT c.organization_id, c.user_id, u.is_active, u.email_verified_at
    FROM public.user_password_credentials c
    JOIN public.users u ON c.organization_id = u.organization_id AND c.user_id = u.id
    JOIN public.organizations o ON c.organization_id = o.id
    WHERE pg_catalog.lower(c.email) = pg_catalog.lower(pg_catalog.btrim(p_email))
      AND o.is_active = TRUE
    LIMIT 1;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

CREATE OR REPLACE FUNCTION public.fn_auth_lookup_atlassian_identity(p_cloud_id TEXT, p_account_id TEXT)
RETURNS TABLE (
    organization_id UUID,
    org_is_active BOOLEAN,
    user_id UUID,
    user_is_active BOOLEAN
) AS $$
BEGIN
    RETURN QUERY
    SELECT o.id AS organization_id,
           o.is_active AS org_is_active,
           u.id AS user_id,
           u.is_active AS user_is_active
    FROM public.organizations o
    LEFT JOIN public.user_oauth_accounts oa
      ON oa.organization_id = o.id
     AND oa.provider = 'ATLASSIAN'
     AND oa.provider_account_id = p_account_id
    LEFT JOIN public.users u
      ON u.organization_id = o.id
     AND (u.id = oa.user_id OR u.atlassian_account_id = p_account_id)
    WHERE o.atlassian_cloud_id = p_cloud_id
    ORDER BY (oa.user_id IS NOT NULL) DESC NULLS LAST
    LIMIT 1;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

CREATE OR REPLACE FUNCTION public.fn_auth_lookup_action_token(p_token_type TEXT, p_token_hash CHAR(64))
RETURNS TABLE (
    organization_id UUID,
    user_id UUID
) AS $$
BEGIN
    RETURN QUERY
    SELECT t.organization_id, t.user_id
    FROM public.auth_action_tokens t
    WHERE t.token_type = p_token_type
      AND t.token_hash = p_token_hash
      AND t.consumed_at IS NULL
    LIMIT 1;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

CREATE OR REPLACE FUNCTION public.fn_auth_lookup_refresh_session(p_token_hash CHAR(64))
RETURNS TABLE (
    organization_id UUID,
    session_id UUID,
    family_id UUID,
    user_id UUID
) AS $$
BEGIN
    RETURN QUERY
    SELECT s.organization_id, s.id AS session_id, s.family_id, s.user_id
    FROM public.refresh_sessions s
    WHERE s.token_hash = p_token_hash
    LIMIT 1;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

REVOKE ALL ON FUNCTION
    public.fn_auth_lookup_user_by_email(TEXT),
    public.fn_auth_lookup_atlassian_identity(TEXT, TEXT),
    public.fn_auth_lookup_action_token(TEXT, CHAR(64)),
    public.fn_auth_lookup_refresh_session(CHAR(64))
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
    public.fn_auth_lookup_user_by_email(TEXT),
    public.fn_auth_lookup_atlassian_identity(TEXT, TEXT),
    public.fn_auth_lookup_action_token(TEXT, CHAR(64)),
    public.fn_auth_lookup_refresh_session(CHAR(64))
TO audittrail_app;

-- ============================================================================
-- 3. ACTIVE CHALLENGE EXPIRY INDEX
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_sig_reauth_active_expiry
    ON public.signature_reauth_challenges (expires_at)
    WHERE status = 'ACTIVE';

-- ============================================================================
-- 4. GLOBAL PUBLIC & DANGEROUS PRIVILEGE HARDENING
-- ============================================================================

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE TRIGGER, MAINTAIN, TRUNCATE ON ALL TABLES IN SCHEMA public
    FROM audittrail_app, audittrail_readonly_auditor;

-- Preserve explicit immutable protections on audit_events and electronic_signatures
REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_events FROM audittrail_app, audittrail_readonly_auditor;
REVOKE UPDATE, DELETE, TRUNCATE ON public.electronic_signatures FROM audittrail_app, audittrail_readonly_auditor;

-- ============================================================================
-- 5. POST-MIGRATION PRIVILEGE VERIFICATION
-- ============================================================================

DO $$
DECLARE
    v_tbl RECORD;
BEGIN
    FOR v_tbl IN
        SELECT tablename
        FROM pg_catalog.pg_tables
        WHERE schemaname = 'public'
    LOOP
        IF EXISTS (
            SELECT 1
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
            WHERE n.nspname = 'public'
              AND c.relname = v_tbl.tablename
              AND a.grantee = 0::oid
        ) THEN
            RAISE EXCEPTION 'POSTCHECK_FAILED: PUBLIC holds ACL privilege on public.%', v_tbl.tablename;
        END IF;

        IF pg_catalog.has_table_privilege('audittrail_app', pg_catalog.format('%I.%I', 'public', v_tbl.tablename), 'TRUNCATE, TRIGGER, MAINTAIN') THEN
            RAISE EXCEPTION 'POSTCHECK_FAILED: audittrail_app holds TRUNCATE/TRIGGER/MAINTAIN on public.%', v_tbl.tablename;
        END IF;

        IF pg_catalog.has_table_privilege('audittrail_readonly_auditor', pg_catalog.format('%I.%I', 'public', v_tbl.tablename), 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, MAINTAIN') THEN
            RAISE EXCEPTION 'POSTCHECK_FAILED: audittrail_readonly_auditor holds write/DDL privilege on public.%', v_tbl.tablename;
        END IF;
    END LOOP;
END $$;

COMMIT;

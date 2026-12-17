-- ============================================================================
-- AUDITTRAIL AI — RENDER STAGING ADAPTATION FOR MIGRATION 014
-- Target Database: audittrail_staging ONLY
-- Execution Order: Step 9 (after 013_render_option_a_tenant_lookup.sql)
-- Purpose:
--   1. Preserves all historical 014 hardening (UTC audit chain trigger,
--      idx_sig_reauth_active_expiry, global PUBLIC/DDL revocations, and
--      post-migration catalog privilege assertions).
--   2. Correction A: Converts fn_audit_chain_trigger() to SECURITY INVOKER
--      (preserving search_path = pg_catalog, pg_temp) so audit_events INSERTs
--      run as audittrail_app inside withTenantTransaction() under FORCE RLS
--      without requiring BYPASSRLS on the migration owner.
--   3. Correction B (Option B): Transfers ownership of the 4 Migration 010/014
--      pre-auth lookup functions to audittrail_tenant_lookup_owner
--      (NOLOGIN, NOINHERIT, NOSUPERUSER, NOBYPASSRLS) with column-level SELECT
--      grants (excluding password_hash) and GUC-bound SELECT RLS policies.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. FAIL-CLOSED PREFLIGHT CHECKS
-- ============================================================================

DO $$
DECLARE
    v_owner RECORD;
    v_app RECORD;
BEGIN
    IF pg_catalog.current_database() <> 'audittrail_staging' THEN
        RAISE EXCEPTION 'ABORT: Refusing to run Render staging 014 on database %', pg_catalog.current_database();
    END IF;

    IF pg_catalog.to_regclass('public.audit_events') IS NULL
       OR pg_catalog.to_regclass('public.audit_sequence_counters') IS NULL
       OR pg_catalog.to_regclass('public.signature_reauth_challenges') IS NULL
       OR pg_catalog.to_regclass('public.organizations') IS NULL
       OR pg_catalog.to_regclass('public.users') IS NULL
       OR pg_catalog.to_regclass('public.user_password_credentials') IS NULL
       OR pg_catalog.to_regclass('public.user_oauth_accounts') IS NULL
       OR pg_catalog.to_regclass('public.auth_action_tokens') IS NULL
       OR pg_catalog.to_regclass('public.refresh_sessions') IS NULL
       OR pg_catalog.to_regprocedure('public.fn_audit_chain_trigger()') IS NULL
       OR pg_catalog.to_regprocedure('public.fn_canonical_json_text(jsonb)') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required tables or functions for Render Migration 014 are missing';
    END IF;

    SELECT r.rolsuper, r.rolbypassrls
    INTO v_app
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'audittrail_app';

    IF NOT FOUND OR v_app.rolsuper OR v_app.rolbypassrls THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: audittrail_app must exist and hold NOSUPERUSER NOBYPASSRLS';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: audittrail_readonly_auditor does not exist';
    END IF;

    SELECT r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole
    INTO v_owner
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = 'audittrail_tenant_lookup_owner';

    IF NOT FOUND
       OR v_owner.rolcanlogin
       OR v_owner.rolinherit
       OR v_owner.rolsuper
       OR v_owner.rolbypassrls
       OR v_owner.rolcreatedb
       OR v_owner.rolcreaterole THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: audittrail_tenant_lookup_owner must exist from 013 with NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS';
    END IF;

    -- Verify executing role holds ADMIN OPTION on audittrail_tenant_lookup_owner (or SUPERUSER)
    -- required in PostgreSQL 16+/18 to GRANT/REVOKE role membership for ALTER FUNCTION OWNER TO
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_auth_members m
        JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
        JOIN pg_catalog.pg_roles mem ON mem.oid = m.member
        WHERE r.rolname = 'audittrail_tenant_lookup_owner'
          AND mem.rolname = CURRENT_USER
          AND m.admin_option = TRUE
    ) AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = CURRENT_USER AND rolsuper = TRUE
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Executing role % must hold ADMIN OPTION on audittrail_tenant_lookup_owner to transfer function ownership', CURRENT_USER;
    END IF;
END $$;

-- ============================================================================
-- 2. CORRECTION A: fn_audit_chain_trigger() AS SECURITY INVOKER
--    audittrail_app holds SELECT, INSERT, UPDATE on audit_sequence_counters
--    and executes inside withTenantTransaction() with app.current_organization_id.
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
$$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp;

REVOKE ALL ON FUNCTION public.fn_audit_chain_trigger() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

ALTER FUNCTION public.fn_set_updated_at() SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION public.fn_canonical_json_text(jsonb) SET search_path = pg_catalog, pg_temp;
ALTER FUNCTION public.fn_prohibit_audit_mutation() SET search_path = pg_catalog, pg_temp;

CREATE OR REPLACE FUNCTION public.fn_init_tenant_audit_counter()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO public.audit_sequence_counters (organization_id, current_sequence, last_event_hash)
    VALUES (NEW.id, 0, pg_catalog.repeat('0', 64))
    ON CONFLICT (organization_id) DO NOTHING;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp;

-- ============================================================================
-- 3. CORRECTION B (OPTION B): COLUMN-SCOPED + GUC-BOUND PRE-AUTH LOOKUPS
--    Reuses audittrail_tenant_lookup_owner (NOBYPASSRLS) from 013.
--    Never grants SELECT on user_password_credentials.password_hash.
-- ============================================================================

GRANT USAGE ON SCHEMA public TO audittrail_tenant_lookup_owner;
GRANT SELECT (id, is_active, atlassian_cloud_id)
    ON public.organizations TO audittrail_tenant_lookup_owner;
GRANT SELECT (id, organization_id, is_active, email_verified_at, atlassian_account_id)
    ON public.users TO audittrail_tenant_lookup_owner;
GRANT SELECT (organization_id, user_id, email)
    ON public.user_password_credentials TO audittrail_tenant_lookup_owner;
GRANT SELECT (organization_id, user_id, provider, provider_account_id)
    ON public.user_oauth_accounts TO audittrail_tenant_lookup_owner;
GRANT SELECT (organization_id, user_id, token_type, token_hash, consumed_at)
    ON public.auth_action_tokens TO audittrail_tenant_lookup_owner;
GRANT SELECT (id, organization_id, family_id, user_id, token_hash)
    ON public.refresh_sessions TO audittrail_tenant_lookup_owner;

-- GUC-bound SELECT RLS policies (return 0 rows outside lookup functions)
DROP POLICY IF EXISTS tenant_lookup_owner_org_by_id ON public.organizations;
CREATE POLICY tenant_lookup_owner_org_by_id ON public.organizations
    FOR SELECT
    TO audittrail_tenant_lookup_owner
    USING (
        NULLIF(pg_catalog.current_setting('app.lookup_org_id', true), '') IS NOT NULL
        AND id = NULLIF(pg_catalog.current_setting('app.lookup_org_id', true), '')::UUID
    );

DROP POLICY IF EXISTS tenant_lookup_owner_org_by_cloud ON public.organizations;
CREATE POLICY tenant_lookup_owner_org_by_cloud ON public.organizations
    FOR SELECT
    TO audittrail_tenant_lookup_owner
    USING (
        NULLIF(pg_catalog.current_setting('app.lookup_cloud_id', true), '') IS NOT NULL
        AND atlassian_cloud_id = NULLIF(pg_catalog.current_setting('app.lookup_cloud_id', true), '')
    );

DROP POLICY IF EXISTS tenant_lookup_owner_users_select ON public.users;
CREATE POLICY tenant_lookup_owner_users_select ON public.users
    FOR SELECT
    TO audittrail_tenant_lookup_owner
    USING (
        NULLIF(pg_catalog.current_setting('app.lookup_org_id', true), '') IS NOT NULL
        AND organization_id = NULLIF(pg_catalog.current_setting('app.lookup_org_id', true), '')::UUID
        AND (
            (
                NULLIF(pg_catalog.current_setting('app.lookup_user_id', true), '') IS NOT NULL
                AND id = NULLIF(pg_catalog.current_setting('app.lookup_user_id', true), '')::UUID
            )
            OR (
                NULLIF(pg_catalog.current_setting('app.lookup_account_id', true), '') IS NOT NULL
                AND atlassian_account_id = NULLIF(pg_catalog.current_setting('app.lookup_account_id', true), '')
            )
        )
    );

DROP POLICY IF EXISTS tenant_lookup_owner_pwd_cred_select ON public.user_password_credentials;
CREATE POLICY tenant_lookup_owner_pwd_cred_select ON public.user_password_credentials
    FOR SELECT
    TO audittrail_tenant_lookup_owner
    USING (
        NULLIF(pg_catalog.current_setting('app.lookup_email', true), '') IS NOT NULL
        AND pg_catalog.lower(email) = NULLIF(pg_catalog.current_setting('app.lookup_email', true), '')
    );

DROP POLICY IF EXISTS tenant_lookup_owner_oauth_select ON public.user_oauth_accounts;
CREATE POLICY tenant_lookup_owner_oauth_select ON public.user_oauth_accounts
    FOR SELECT
    TO audittrail_tenant_lookup_owner
    USING (
        NULLIF(pg_catalog.current_setting('app.lookup_org_id', true), '') IS NOT NULL
        AND NULLIF(pg_catalog.current_setting('app.lookup_account_id', true), '') IS NOT NULL
        AND organization_id = NULLIF(pg_catalog.current_setting('app.lookup_org_id', true), '')::UUID
        AND provider = 'ATLASSIAN'
        AND provider_account_id = NULLIF(pg_catalog.current_setting('app.lookup_account_id', true), '')
    );

DROP POLICY IF EXISTS tenant_lookup_owner_action_token_select ON public.auth_action_tokens;
CREATE POLICY tenant_lookup_owner_action_token_select ON public.auth_action_tokens
    FOR SELECT
    TO audittrail_tenant_lookup_owner
    USING (
        NULLIF(pg_catalog.current_setting('app.lookup_token_type', true), '') IS NOT NULL
        AND NULLIF(pg_catalog.current_setting('app.lookup_token_hash', true), '') IS NOT NULL
        AND token_type = NULLIF(pg_catalog.current_setting('app.lookup_token_type', true), '')
        AND token_hash = NULLIF(pg_catalog.current_setting('app.lookup_token_hash', true), '')
        AND consumed_at IS NULL
    );

DROP POLICY IF EXISTS tenant_lookup_owner_refresh_select ON public.refresh_sessions;
CREATE POLICY tenant_lookup_owner_refresh_select ON public.refresh_sessions
    FOR SELECT
    TO audittrail_tenant_lookup_owner
    USING (
        NULLIF(pg_catalog.current_setting('app.lookup_refresh_token_hash', true), '') IS NOT NULL
        AND token_hash = NULLIF(pg_catalog.current_setting('app.lookup_refresh_token_hash', true), '')
    );

-- Pre-auth lookup functions (VOLATILE so transaction-local GUCs can be set & cleared)
CREATE OR REPLACE FUNCTION public.fn_auth_lookup_user_by_email(p_email TEXT)
RETURNS TABLE (
    organization_id UUID,
    user_id UUID,
    is_active BOOLEAN,
    email_verified_at TIMESTAMPTZ
) AS $$
DECLARE
    v_email TEXT;
    v_org_id UUID;
    v_user_id UUID;
    v_user_active BOOLEAN;
    v_email_verified TIMESTAMPTZ;
    v_org_active BOOLEAN;
BEGIN
    v_email := NULLIF(pg_catalog.lower(pg_catalog.btrim(p_email)), '');
    IF v_email IS NULL THEN
        RETURN;
    END IF;

    PERFORM pg_catalog.set_config('app.lookup_email', v_email, true);
    BEGIN
        SELECT c.organization_id, c.user_id
        INTO v_org_id, v_user_id
        FROM public.user_password_credentials c
        WHERE pg_catalog.lower(c.email) = v_email
        LIMIT 1;

        IF FOUND THEN
            PERFORM pg_catalog.set_config('app.lookup_org_id', v_org_id::TEXT, true);
            PERFORM pg_catalog.set_config('app.lookup_user_id', v_user_id::TEXT, true);

            SELECT u.is_active, u.email_verified_at, o.is_active
            INTO v_user_active, v_email_verified, v_org_active
            FROM public.users u
            JOIN public.organizations o ON o.id = u.organization_id
            WHERE u.organization_id = v_org_id
              AND u.id = v_user_id
              AND o.is_active = TRUE
            LIMIT 1;

            IF FOUND THEN
                organization_id := v_org_id;
                user_id := v_user_id;
                is_active := v_user_active;
                email_verified_at := v_email_verified;
                RETURN NEXT;
            END IF;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        PERFORM pg_catalog.set_config('app.lookup_email', '', true);
        PERFORM pg_catalog.set_config('app.lookup_org_id', '', true);
        PERFORM pg_catalog.set_config('app.lookup_user_id', '', true);
        RAISE;
    END;

    PERFORM pg_catalog.set_config('app.lookup_email', '', true);
    PERFORM pg_catalog.set_config('app.lookup_org_id', '', true);
    PERFORM pg_catalog.set_config('app.lookup_user_id', '', true);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

CREATE OR REPLACE FUNCTION public.fn_auth_lookup_atlassian_identity(p_cloud_id TEXT, p_account_id TEXT)
RETURNS TABLE (
    organization_id UUID,
    org_is_active BOOLEAN,
    user_id UUID,
    user_is_active BOOLEAN
) AS $$
DECLARE
    v_cloud_id TEXT;
    v_account_id TEXT;
    v_org_id UUID;
    v_org_active BOOLEAN;
    v_oa_user_id UUID;
BEGIN
    v_cloud_id := NULLIF(pg_catalog.btrim(p_cloud_id), '');
    v_account_id := NULLIF(pg_catalog.btrim(p_account_id), '');
    IF v_cloud_id IS NULL THEN
        RETURN;
    END IF;

    PERFORM pg_catalog.set_config('app.lookup_cloud_id', v_cloud_id, true);
    BEGIN
        SELECT o.id, o.is_active
        INTO v_org_id, v_org_active
        FROM public.organizations o
        WHERE o.atlassian_cloud_id = v_cloud_id
        LIMIT 1;

        IF FOUND THEN
            PERFORM pg_catalog.set_config('app.lookup_org_id', v_org_id::TEXT, true);
            IF v_account_id IS NOT NULL THEN
                PERFORM pg_catalog.set_config('app.lookup_account_id', v_account_id, true);
                SELECT oa.user_id
                INTO v_oa_user_id
                FROM public.user_oauth_accounts oa
                WHERE oa.organization_id = v_org_id
                  AND oa.provider = 'ATLASSIAN'
                  AND oa.provider_account_id = v_account_id
                LIMIT 1;
                IF v_oa_user_id IS NOT NULL THEN
                    PERFORM pg_catalog.set_config('app.lookup_user_id', v_oa_user_id::TEXT, true);
                END IF;
            END IF;

            RETURN QUERY
            SELECT v_org_id AS organization_id,
                   v_org_active AS org_is_active,
                   u.id AS user_id,
                   u.is_active AS user_is_active
            FROM (SELECT 1) AS dummy
            LEFT JOIN public.users u
              ON u.organization_id = v_org_id
             AND (
                 (v_oa_user_id IS NOT NULL AND u.id = v_oa_user_id)
                 OR (v_account_id IS NOT NULL AND u.atlassian_account_id = v_account_id)
             )
            ORDER BY (u.id = v_oa_user_id) DESC NULLS LAST
            LIMIT 1;
        END IF;
    EXCEPTION WHEN OTHERS THEN
        PERFORM pg_catalog.set_config('app.lookup_cloud_id', '', true);
        PERFORM pg_catalog.set_config('app.lookup_org_id', '', true);
        PERFORM pg_catalog.set_config('app.lookup_account_id', '', true);
        PERFORM pg_catalog.set_config('app.lookup_user_id', '', true);
        RAISE;
    END;

    PERFORM pg_catalog.set_config('app.lookup_cloud_id', '', true);
    PERFORM pg_catalog.set_config('app.lookup_org_id', '', true);
    PERFORM pg_catalog.set_config('app.lookup_account_id', '', true);
    PERFORM pg_catalog.set_config('app.lookup_user_id', '', true);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

CREATE OR REPLACE FUNCTION public.fn_auth_lookup_action_token(p_token_type TEXT, p_token_hash CHAR(64))
RETURNS TABLE (
    organization_id UUID,
    user_id UUID
) AS $$
DECLARE
    v_type TEXT;
    v_hash CHAR(64);
BEGIN
    v_type := NULLIF(pg_catalog.btrim(p_token_type), '');
    v_hash := NULLIF(pg_catalog.btrim(p_token_hash), '');
    IF v_type IS NULL OR v_hash IS NULL THEN
        RETURN;
    END IF;

    PERFORM pg_catalog.set_config('app.lookup_token_type', v_type, true);
    PERFORM pg_catalog.set_config('app.lookup_token_hash', v_hash, true);
    BEGIN
        RETURN QUERY
        SELECT t.organization_id, t.user_id
        FROM public.auth_action_tokens t
        WHERE t.token_type = v_type
          AND t.token_hash = v_hash
          AND t.consumed_at IS NULL
        LIMIT 1;
    EXCEPTION WHEN OTHERS THEN
        PERFORM pg_catalog.set_config('app.lookup_token_type', '', true);
        PERFORM pg_catalog.set_config('app.lookup_token_hash', '', true);
        RAISE;
    END;

    PERFORM pg_catalog.set_config('app.lookup_token_type', '', true);
    PERFORM pg_catalog.set_config('app.lookup_token_hash', '', true);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

CREATE OR REPLACE FUNCTION public.fn_auth_lookup_refresh_session(p_token_hash CHAR(64))
RETURNS TABLE (
    organization_id UUID,
    session_id UUID,
    family_id UUID,
    user_id UUID
) AS $$
DECLARE
    v_hash CHAR(64);
BEGIN
    v_hash := NULLIF(pg_catalog.btrim(p_token_hash), '');
    IF v_hash IS NULL THEN
        RETURN;
    END IF;

    PERFORM pg_catalog.set_config('app.lookup_refresh_token_hash', v_hash, true);
    BEGIN
        RETURN QUERY
        SELECT s.organization_id, s.id AS session_id, s.family_id, s.user_id
        FROM public.refresh_sessions s
        WHERE s.token_hash = v_hash
        LIMIT 1;
    EXCEPTION WHEN OTHERS THEN
        PERFORM pg_catalog.set_config('app.lookup_refresh_token_hash', '', true);
        RAISE;
    END;

    PERFORM pg_catalog.set_config('app.lookup_refresh_token_hash', '', true);
END;
$$ LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

-- Least-privilege execution grants (must run while CURRENT_USER owns the functions)
REVOKE ALL ON FUNCTION
    public.fn_auth_lookup_user_by_email(TEXT),
    public.fn_auth_lookup_atlassian_identity(TEXT, TEXT),
    public.fn_auth_lookup_action_token(TEXT, CHAR(64)),
    public.fn_auth_lookup_refresh_session(CHAR(64))
FROM PUBLIC, audittrail_readonly_auditor;

GRANT EXECUTE ON FUNCTION
    public.fn_auth_lookup_user_by_email(TEXT),
    public.fn_auth_lookup_atlassian_identity(TEXT, TEXT),
    public.fn_auth_lookup_action_token(TEXT, CHAR(64)),
    public.fn_auth_lookup_refresh_session(CHAR(64))
TO audittrail_app;

-- Transfer ownership of the 4 pre-auth lookup functions to audittrail_tenant_lookup_owner
GRANT audittrail_tenant_lookup_owner TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
GRANT CREATE ON SCHEMA public TO audittrail_tenant_lookup_owner;
ALTER FUNCTION public.fn_auth_lookup_user_by_email(TEXT) OWNER TO audittrail_tenant_lookup_owner;
ALTER FUNCTION public.fn_auth_lookup_atlassian_identity(TEXT, TEXT) OWNER TO audittrail_tenant_lookup_owner;
ALTER FUNCTION public.fn_auth_lookup_action_token(TEXT, CHAR(64)) OWNER TO audittrail_tenant_lookup_owner;
ALTER FUNCTION public.fn_auth_lookup_refresh_session(CHAR(64)) OWNER TO audittrail_tenant_lookup_owner;
REVOKE CREATE ON SCHEMA public FROM audittrail_tenant_lookup_owner;
REVOKE SET OPTION FOR audittrail_tenant_lookup_owner FROM CURRENT_USER;

-- ============================================================================
-- 4. ACTIVE CHALLENGE EXPIRY INDEX & GLOBAL PRIVILEGE HARDENING (FROM 014)
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_sig_reauth_active_expiry
    ON public.signature_reauth_challenges (expires_at)
    WHERE status = 'ACTIVE';

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE TRIGGER, MAINTAIN, TRUNCATE ON ALL TABLES IN SCHEMA public
    FROM audittrail_app, audittrail_readonly_auditor;
REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_events FROM audittrail_app, audittrail_readonly_auditor;
REVOKE UPDATE, DELETE, TRUNCATE ON public.electronic_signatures FROM audittrail_app, audittrail_readonly_auditor;

-- ============================================================================
-- 5. POST-MIGRATION CATALOG & PRIVILEGE ASSERTIONS
-- ============================================================================

DO $$
DECLARE
    v_tbl RECORD;
    v_chain_secdef BOOLEAN;
    v_fn RECORD;
BEGIN
    SELECT p.prosecdef INTO v_chain_secdef
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'fn_audit_chain_trigger';

    IF v_chain_secdef IS DISTINCT FROM FALSE THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: fn_audit_chain_trigger() must be SECURITY INVOKER';
    END IF;

    IF NOT pg_catalog.has_schema_privilege('audittrail_tenant_lookup_owner', 'public', 'USAGE') THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: audittrail_tenant_lookup_owner lacks USAGE on schema public';
    END IF;

    IF pg_catalog.has_schema_privilege('audittrail_tenant_lookup_owner', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: audittrail_tenant_lookup_owner retained CREATE on schema public';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
        WHERE n.nspname = 'public' AND a.grantee = 0::oid AND a.privilege_type = 'CREATE'
    ) THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: PUBLIC holds CREATE privilege on schema public';
    END IF;

    IF pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.user_password_credentials', 'password_hash', 'SELECT') THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: audittrail_tenant_lookup_owner must not hold SELECT on password_hash';
    END IF;

    IF NOT pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'id', 'SELECT')
       OR NOT pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'is_active', 'SELECT')
       OR NOT pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'atlassian_cloud_id', 'SELECT') THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: audittrail_tenant_lookup_owner lacks required column-level SELECT on public.organizations';
    END IF;

    IF pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'name', 'SELECT')
       OR pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'slug', 'SELECT') THEN
        RAISE EXCEPTION 'POSTCHECK_FAILED: audittrail_tenant_lookup_owner must not hold SELECT on organizations.name or slug';
    END IF;

    FOR v_fn IN
        SELECT p.oid, p.proname, p.prosecdef, p.proconfig, p.proacl, r.rolname AS owner_name
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname IN (
              'fn_auth_lookup_user_by_email',
              'fn_auth_lookup_atlassian_identity',
              'fn_auth_lookup_action_token',
              'fn_auth_lookup_refresh_session'
          )
    LOOP
        IF v_fn.owner_name <> 'audittrail_tenant_lookup_owner' OR NOT v_fn.prosecdef THEN
            RAISE EXCEPTION 'POSTCHECK_FAILED: % must be SECURITY DEFINER owned by audittrail_tenant_lookup_owner', v_fn.proname;
        END IF;
        IF v_fn.proconfig IS NULL OR NOT ('search_path=pg_catalog, pg_temp' = ANY(v_fn.proconfig)) THEN
            RAISE EXCEPTION 'POSTCHECK_FAILED: % must lock search_path = pg_catalog, pg_temp', v_fn.proname;
        END IF;
        IF v_fn.proacl IS NULL
           OR EXISTS (
               SELECT 1
               FROM pg_catalog.aclexplode(v_fn.proacl) a
               WHERE a.grantee = 0::oid
                 AND a.privilege_type = 'EXECUTE'
           )
           OR pg_catalog.has_function_privilege('audittrail_readonly_auditor', v_fn.oid, 'EXECUTE')
           OR NOT pg_catalog.has_function_privilege('audittrail_app', v_fn.oid, 'EXECUTE') THEN
            RAISE EXCEPTION 'POSTCHECK_FAILED: % has invalid EXECUTE ACLs', v_fn.proname;
        END IF;
    END LOOP;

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

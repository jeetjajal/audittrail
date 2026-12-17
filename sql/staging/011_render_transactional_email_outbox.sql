-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 011: DURABLE TRANSACTIONAL EMAIL OUTBOX
-- Version: 2.2.5 (Security Patch: Semantic Policy & Privilege Preservation)
-- Target: PostgreSQL 18.6
-- Execution Models:
--   Model A (Recommended): Execute as `postgres` (or database/table owner) in
--     a single atomic transaction.
--   Model B (Restricted Migrator): Valid ONLY if `audittrail_migrator` already
--     owns `public.organizations` and `public.users`, holds `USAGE WITH GRANT
--     OPTION` and `CREATE WITH GRANT OPTION` on schema `public` (or owns
--     schema `public`), and DBA pre-runs:
--       CREATE ROLE audittrail_outbox_router
--           WITH NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
--       GRANT audittrail_outbox_router TO audittrail_migrator WITH INHERIT FALSE, SET TRUE;
--     (If `audittrail_outbox_router` already exists, it MUST have NO prior
--      explicit schema `public` ACL grants and NO other role memberships.)
--     Immediately after executing Migration 011, DBA MUST revoke ONLY the
--     temporary ownership-transfer membership:
--       REVOKE audittrail_outbox_router FROM audittrail_migrator;
-- ============================================================================

BEGIN;

DO $$
BEGIN
    IF pg_catalog.current_database() <> 'audittrail_staging' THEN
        RAISE EXCEPTION 'ABORT: Refusing to run Render staging 011 on database %', pg_catalog.current_database();
    END IF;
END $$;

-- ============================================================================
-- 1. FAIL-CLOSED PREFLIGHT CHECKS
--    Validates base objects, catalog ACLs on schema public, organizations RLS
--    policy expression/scope, absence of colliding objects, and router role.
-- ============================================================================

DO $$
DECLARE
    v_oid REGCLASS;
    v_org_rel RECORD;
    v_org_pol RECORD;
    v_norm_qual TEXT;
    v_norm_with_check TEXT;
    v_canonical_org_exprs CONSTANT TEXT[] := ARRAY[
        '(id=(nullif(current_setting(''app.current_organization_id'',true),''''))::uuid)',
        '(id=nullif(current_setting(''app.current_organization_id'',true),'''')::uuid)',
        'id=(nullif(current_setting(''app.current_organization_id'',true),''''))::uuid',
        'id=nullif(current_setting(''app.current_organization_id'',true),'''')::uuid'
    ];
    v_pol RECORD;
    v_unexpected_creator RECORD;
    v_schema_priv_rec RECORD;
    v_router_oid OID;
    v_router_attrs RECORD;
    v_member_rec RECORD;
    v_exec_is_super BOOLEAN := FALSE;
BEGIN
    -- 1a. Verify prerequisite base relations, trigger helper, and runtime roles
    IF pg_catalog.to_regclass('public.organizations') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required table public.organizations does not exist';
    END IF;
    IF pg_catalog.to_regclass('public.users') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required table public.users does not exist';
    END IF;
    IF pg_catalog.to_regprocedure('public.fn_set_updated_at()') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required trigger function public.fn_set_updated_at() does not exist';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_app') THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required runtime role audittrail_app does not exist';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required auditor role audittrail_readonly_auditor does not exist';
    END IF;

    -- 1b. Inspect schema `public` ACLs via pg_namespace + aclexplode() (shadowing defense)
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
        ) a
        WHERE n.nspname = 'public'
          AND a.grantee = 0
          AND a.privilege_type = 'CREATE'
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: PUBLIC holds CREATE privilege on schema public (object shadowing risk)';
    END IF;

    IF pg_catalog.has_schema_privilege('audittrail_app', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Runtime role audittrail_app holds unexpected CREATE privilege on schema public';
    END IF;
    IF pg_catalog.has_schema_privilege('audittrail_readonly_auditor', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Auditor role audittrail_readonly_auditor holds unexpected CREATE privilege on schema public';
    END IF;

    FOR v_unexpected_creator IN
        SELECT r.rolname AS grantee_name
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
        ) a
        JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE n.nspname = 'public'
          AND a.privilege_type = 'CREATE'
          AND a.grantee <> n.nspowner
          AND NOT r.rolsuper
          AND r.rolname <> 'audittrail_migrator'
    LOOP
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Untrusted role % holds CREATE privilege on schema public', v_unexpected_creator.grantee_name;
    END LOOP;

    -- 1c. Verify public.organizations RLS, FORCE RLS, and exact tenant_isolation_org policy
    SELECT c.relrowsecurity, c.relforcerowsecurity
    INTO v_org_rel
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'organizations';

    IF NOT v_org_rel.relrowsecurity OR NOT v_org_rel.relforcerowsecurity THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: public.organizations must have ENABLE and FORCE ROW LEVEL SECURITY active';
    END IF;

    SELECT policyname, permissive, cmd, roles, qual, with_check
    INTO v_org_pol
    FROM pg_catalog.pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'organizations'
      AND policyname = 'tenant_isolation_org';

    IF NOT FOUND THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Expected policy tenant_isolation_org is missing on public.organizations';
    END IF;

    IF v_org_pol.permissive <> 'PERMISSIVE' OR v_org_pol.cmd <> 'ALL' THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Policy tenant_isolation_org has unexpected type/command (% / %)', v_org_pol.permissive, v_org_pol.cmd;
    END IF;

    IF NOT (v_org_pol.roles IS NOT NULL
            AND pg_catalog.cardinality(v_org_pol.roles) = 2
            AND v_org_pol.roles @> ARRAY['audittrail_app', 'audittrail_readonly_auditor']::name[]
            AND v_org_pol.roles <@ ARRAY['audittrail_app', 'audittrail_readonly_auditor']::name[]) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Policy tenant_isolation_org must apply exclusively to (audittrail_app, audittrail_readonly_auditor); found (%)', v_org_pol.roles;
    END IF;

    IF v_org_pol.qual IS NULL OR v_org_pol.with_check IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Policy tenant_isolation_org must define both USING and WITH CHECK expressions';
    END IF;

    -- Normalize canonical SQL 008 expression: id = NULLIF(current_setting('app.current_organization_id', true), '')::UUID
    v_norm_qual := pg_catalog.regexp_replace(
        pg_catalog.regexp_replace(
            pg_catalog.regexp_replace(
                pg_catalog.lower(v_org_pol.qual),
                'pg_catalog\.', '', 'g'
            ),
            '::text\y', '', 'g'
        ),
        '\s+', '', 'g'
    );

    v_norm_with_check := pg_catalog.regexp_replace(
        pg_catalog.regexp_replace(
            pg_catalog.regexp_replace(
                pg_catalog.lower(v_org_pol.with_check),
                'pg_catalog\.', '', 'g'
            ),
            '::text\y', '', 'g'
        ),
        '\s+', '', 'g'
    );

    IF NOT (v_norm_qual = ANY(v_canonical_org_exprs))
       OR NOT (v_norm_with_check = ANY(v_canonical_org_exprs)) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Policy tenant_isolation_org does not match canonical expression id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::UUID (qual=%, with_check=%)',
            v_org_pol.qual, v_org_pol.with_check;
    END IF;

    -- Reject ANY unexpected permissive policy or conflicting restrictive policy on public.organizations
    FOR v_pol IN
        SELECT policyname, permissive, cmd, roles
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'organizations'
          AND policyname <> 'tenant_isolation_org'
    LOOP
        IF v_pol.policyname = 'outbox_router_active_org_select' THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Policy outbox_router_active_org_select already exists on public.organizations';
        END IF;

        IF v_pol.permissive = 'PERMISSIVE' THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Unexpected permissive policy % exists on public.organizations (cmd=%, roles=%)',
                v_pol.policyname, v_pol.cmd, v_pol.roles;
        END IF;

        IF v_pol.permissive = 'RESTRICTIVE'
           AND (v_pol.roles && ARRAY['public', 'audittrail_outbox_router', 'audittrail_app', 'audittrail_readonly_auditor']::name[]) THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Restrictive policy % on public.organizations conflicts with tenant or router policies',
                v_pol.policyname;
        END IF;
    END LOOP;

    -- 1d. Fail closed on pre-existing colliding target objects
    IF pg_catalog.to_regclass('public.email_outbox') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Table public.email_outbox already exists';
    END IF;

    FOREACH v_oid IN ARRAY ARRAY[
        pg_catalog.to_regclass('public.idx_email_outbox_org_dispatch_due'),
        pg_catalog.to_regclass('public.idx_email_outbox_org_processing_stale'),
        pg_catalog.to_regclass('public.idx_email_outbox_retention'),
        pg_catalog.to_regclass('public.idx_email_outbox_org_user')
    ]
    LOOP
        IF v_oid IS NOT NULL THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Conflicting index % already exists', v_oid;
        END IF;
    END LOOP;

    IF pg_catalog.to_regprocedure('public.fn_email_outbox_list_due_tenants(integer, integer)') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Function public.fn_email_outbox_list_due_tenants(integer, integer) already exists';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'organizations'
          AND policyname = 'outbox_router_active_org_select'
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Policy outbox_router_active_org_select already exists on public.organizations';
    END IF;

    -- 1e. Router role attribute, explicit schema ACL preservation, and pg_auth_members audit
    SELECT oid, rolcanlogin, rolinherit, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication
    INTO v_router_attrs
    FROM pg_catalog.pg_roles
    WHERE rolname = 'audittrail_outbox_router';

    IF FOUND THEN
        v_router_oid := v_router_attrs.oid;

        IF v_router_attrs.rolcanlogin
           OR v_router_attrs.rolinherit
           OR v_router_attrs.rolsuper
           OR v_router_attrs.rolbypassrls
           OR v_router_attrs.rolcreatedb
           OR v_router_attrs.rolcreaterole
           OR v_router_attrs.rolreplication THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Pre-existing role audittrail_outbox_router has unsafe attributes (expected NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION)';
        END IF;

        IF pg_catalog.has_schema_privilege('audittrail_outbox_router', 'public', 'CREATE') THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Pre-existing role audittrail_outbox_router already holds CREATE privilege on schema public';
        END IF;

        -- Fail closed if pre-existing router role already has explicit direct ACL grants (e.g., USAGE)
        -- on schema public, so rollback never revokes pre-existing schema privileges it did not introduce.
        FOR v_schema_priv_rec IN
            SELECT a.privilege_type
            FROM pg_catalog.pg_namespace n
            CROSS JOIN LATERAL pg_catalog.aclexplode(
                COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
            ) a
            WHERE n.nspname = 'public'
              AND a.grantee = v_router_oid
        LOOP
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Pre-existing role audittrail_outbox_router already holds explicit % privilege on schema public; revoke direct schema privileges before Migration 011 so rollback only removes migration-created grants',
                v_schema_priv_rec.privilege_type;
        END LOOP;

        -- Reject ANY roles granted TO audittrail_outbox_router (inherited privileges)
        FOR v_member_rec IN
            SELECT r.rolname AS granted_role
            FROM pg_catalog.pg_auth_members m
            JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
            WHERE m.member = v_router_oid
        LOOP
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Pre-existing role audittrail_outbox_router unexpectedly inherits role %', v_member_rec.granted_role;
        END LOOP;

        -- Reject ANY members of audittrail_outbox_router other than the executing migrator role,
        -- and verify temporary Model B membership uses INHERIT FALSE, SET TRUE without ADMIN OPTION.
        FOR v_member_rec IN
            SELECT r.rolname AS member_name, m.inherit_option, m.set_option, m.admin_option
            FROM pg_catalog.pg_auth_members m
            JOIN pg_catalog.pg_roles r ON r.oid = m.member
            WHERE m.roleid = v_router_oid
        LOOP
            IF v_member_rec.member_name <> CURRENT_USER THEN
                RAISE EXCEPTION 'PREFLIGHT_FAILED: Unexpected role % holds membership in audittrail_outbox_router', v_member_rec.member_name;
            END IF;

            IF v_member_rec.inherit_option THEN
                RAISE EXCEPTION 'PREFLIGHT_FAILED: Membership of % in audittrail_outbox_router must have INHERIT FALSE', v_member_rec.member_name;
            END IF;

            IF NOT v_member_rec.admin_option AND NOT v_member_rec.set_option THEN
                RAISE EXCEPTION 'PREFLIGHT_FAILED: Membership of % in audittrail_outbox_router must hold ADMIN OPTION or SET OPTION', v_member_rec.member_name;
            END IF;
        END LOOP;

        SELECT rolsuper INTO v_exec_is_super
        FROM pg_catalog.pg_roles
        WHERE rolname = CURRENT_USER;

        IF NOT v_exec_is_super
           AND NOT pg_catalog.pg_has_role(CURRENT_USER, v_router_oid, 'SET')
           AND NOT EXISTS (
               SELECT 1 FROM pg_catalog.pg_auth_members m
               JOIN pg_catalog.pg_roles cur ON cur.oid = m.member
               WHERE m.roleid = v_router_oid AND cur.rolname = CURRENT_USER AND m.admin_option = TRUE
           ) THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Executing role % lacks SET or ADMIN OPTION on audittrail_outbox_router', CURRENT_USER;
        END IF;

        IF pg_catalog.pg_has_role('audittrail_app', v_router_oid, 'MEMBER')
           OR pg_catalog.pg_has_role('audittrail_readonly_auditor', v_router_oid, 'MEMBER') THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Runtime/auditor roles must not hold membership in audittrail_outbox_router';
        END IF;
    END IF;
END $$;

-- ============================================================================
-- 2. PROVISION DEDICATED NOLOGIN ROUTING ROLE IF ABSENT
-- ============================================================================

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_outbox_router') THEN
        CREATE ROLE audittrail_outbox_router
            WITH NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
END $$;

-- ============================================================================
-- 3. TENANT-SCOPED TRANSACTIONAL EMAIL OUTBOX TABLE (TABLE 44)
-- ============================================================================

CREATE TABLE public.email_outbox (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
    user_id UUID NOT NULL,
    template_type VARCHAR(40) NOT NULL CHECK (
        template_type IN (
            'EMAIL_VERIFY',
            'RESEND_EMAIL_VERIFY',
            'PASSWORD_RESET',
            'PASSWORD_RESET_NOTIFICATION'
        )
    ),
    recipient_email VARCHAR(255) NOT NULL,
    encrypted_payload TEXT NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (
        status IN ('PENDING', 'PROCESSING', 'SENT', 'FAILED')
    ),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1 AND max_attempts <= 20),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processing_started_at TIMESTAMPTZ,
    provider_message_id VARCHAR(255),
    last_error VARCHAR(500),
    sent_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_email_outbox_user FOREIGN KEY (organization_id, user_id)
        REFERENCES public.users(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_email_outbox_org_idempotency UNIQUE (organization_id, idempotency_key),
    CONSTRAINT uq_email_outbox_org_id UNIQUE (organization_id, id),
    -- Worker state machine invariants
    CONSTRAINT chk_email_outbox_processing_requires_started CHECK (
        status <> 'PROCESSING' OR processing_started_at IS NOT NULL
    ),
    CONSTRAINT chk_email_outbox_pending_clears_started CHECK (
        status <> 'PENDING' OR processing_started_at IS NULL
    ),
    CONSTRAINT chk_email_outbox_sent_requires_timestamp CHECK (
        status <> 'SENT' OR sent_at IS NOT NULL
    ),
    CONSTRAINT chk_email_outbox_nonsent_clears_timestamp CHECK (
        status = 'SENT' OR sent_at IS NULL
    )
);

CREATE TRIGGER trg_email_outbox_updated_at
BEFORE UPDATE ON public.email_outbox
FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

-- Fail-closed indexes aligned with worker claiming, fairness, and retention
CREATE INDEX idx_email_outbox_org_dispatch_due
    ON public.email_outbox (organization_id, next_attempt_at ASC, created_at ASC)
    WHERE status = 'PENDING';

CREATE INDEX idx_email_outbox_org_processing_stale
    ON public.email_outbox (organization_id, processing_started_at ASC)
    WHERE status = 'PROCESSING';

CREATE INDEX idx_email_outbox_retention
    ON public.email_outbox (organization_id, status, updated_at ASC)
    WHERE status IN ('SENT', 'FAILED');

CREATE INDEX idx_email_outbox_org_user
    ON public.email_outbox (organization_id, user_id, created_at DESC);

-- ============================================================================
-- 4. LEAST-PRIVILEGE GRANTS & FORCE ROW LEVEL SECURITY
-- ============================================================================

REVOKE ALL ON public.email_outbox FROM PUBLIC, audittrail_readonly_auditor;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.email_outbox TO audittrail_app;

-- Grant routing role ONLY scheduling/routing columns; zero payload, PII, or error column access
REVOKE ALL ON public.email_outbox FROM audittrail_outbox_router;
GRANT USAGE ON SCHEMA public TO audittrail_outbox_router;
GRANT SELECT (
    organization_id,
    status,
    attempt_count,
    max_attempts,
    next_attempt_at,
    processing_started_at,
    created_at
) ON public.email_outbox TO audittrail_outbox_router;

GRANT SELECT (id, is_active) ON public.organizations TO audittrail_outbox_router;

ALTER TABLE public.email_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.email_outbox FORCE ROW LEVEL SECURITY;

-- Runtime app policy: tenant-isolated full CRUD (DELETE further constrained below)
CREATE POLICY tenant_isolation_policy ON public.email_outbox
    FOR ALL
    TO audittrail_app
    USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::UUID)
    WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::UUID);

-- Restrict DELETE strictly to terminal SENT / FAILED rows
CREATE POLICY email_outbox_delete_terminal_only ON public.email_outbox
    AS RESTRICTIVE
    FOR DELETE
    TO audittrail_app
    USING (status IN ('SENT', 'FAILED'));

-- Routing role RLS policies: read-only access strictly to active queue rows and active orgs
CREATE POLICY outbox_router_due_select ON public.email_outbox
    FOR SELECT
    TO audittrail_outbox_router
    USING (
        (status = 'PENDING' AND attempt_count < max_attempts)
        OR status = 'PROCESSING'
    );

CREATE POLICY outbox_router_active_org_select ON public.organizations
    FOR SELECT
    TO audittrail_outbox_router
    USING (is_active = TRUE);

-- ============================================================================
-- 5. FAIRNESS-ORDERED ROUTING FUNCTION (POSTGRESQL 18.6 COMPATIBLE)
--    Uses standard SQL LEAST/GREATEST expressions + schema-qualified pg_catalog.make_interval()
--    with search_path = pg_catalog, pg_temp (omitting `public` completely).
-- ============================================================================

CREATE FUNCTION public.fn_email_outbox_list_due_tenants(
    p_limit INTEGER DEFAULT 25,
    p_stale_after_seconds INTEGER DEFAULT 120
)
RETURNS TABLE (
    organization_id UUID
) AS $$
DECLARE
    v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 25), 1), 100);
    v_stale_secs INTEGER := GREATEST(COALESCE(p_stale_after_seconds, 120), 30);
BEGIN
    RETURN QUERY
    SELECT grouped.organization_id
    FROM (
        SELECT
            o.organization_id,
            MIN(
                CASE
                    WHEN o.status = 'PROCESSING' THEN o.processing_started_at
                    ELSE o.next_attempt_at
                END
            ) AS oldest_due_at,
            MIN(o.created_at) AS oldest_created_at
        FROM public.email_outbox o
        JOIN public.organizations org ON org.id = o.organization_id
        WHERE org.is_active = TRUE
          AND (
              (
                  o.status = 'PENDING'
                  AND o.next_attempt_at <= CURRENT_TIMESTAMP
                  AND o.attempt_count < o.max_attempts
              )
              OR (
                  o.status = 'PROCESSING'
                  AND o.processing_started_at <= CURRENT_TIMESTAMP - pg_catalog.make_interval(secs => v_stale_secs)
              )
          )
        GROUP BY o.organization_id
    ) AS grouped
    ORDER BY grouped.oldest_due_at ASC, grouped.oldest_created_at ASC, grouped.organization_id ASC
    LIMIT v_limit;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

-- Restrict EXECUTE strictly to audittrail_app while CURRENT_USER is function owner
REVOKE ALL ON FUNCTION public.fn_email_outbox_list_due_tenants(INTEGER, INTEGER)
FROM PUBLIC, audittrail_readonly_auditor;

GRANT EXECUTE ON FUNCTION public.fn_email_outbox_list_due_tenants(INTEGER, INTEGER)
TO audittrail_app;

-- Temporary SET OPTION + schema CREATE grant solely for PG 18.7 function ownership transfer
GRANT audittrail_outbox_router TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
GRANT CREATE ON SCHEMA public TO audittrail_outbox_router;

ALTER FUNCTION public.fn_email_outbox_list_due_tenants(INTEGER, INTEGER)
    OWNER TO audittrail_outbox_router;

REVOKE CREATE ON SCHEMA public FROM audittrail_outbox_router;
REVOKE SET OPTION FOR audittrail_outbox_router FROM CURRENT_USER;

-- ============================================================================
-- 6. POST-TRANSFER SECURITY INVARIANT ASSERTIONS
-- ============================================================================

DO $$
DECLARE
    v_func_owner NAME;
    v_public_can_exec BOOLEAN := FALSE;
BEGIN
    IF pg_catalog.has_schema_privilege('audittrail_outbox_router', 'public', 'CREATE') THEN
        RAISE EXCEPTION 'SECURITY_ASSERTION_FAILED: audittrail_outbox_router retained CREATE privilege on schema public';
    END IF;

    IF NOT pg_catalog.has_schema_privilege('audittrail_outbox_router', 'public', 'USAGE') THEN
        RAISE EXCEPTION 'SECURITY_ASSERTION_FAILED: audittrail_outbox_router lacks USAGE privilege on schema public';
    END IF;

    SELECT pg_catalog.pg_get_userbyid(p.proowner)
    INTO v_func_owner
    FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure('public.fn_email_outbox_list_due_tenants(integer, integer)');

    IF v_func_owner IS DISTINCT FROM 'audittrail_outbox_router' THEN
        RAISE EXCEPTION 'SECURITY_ASSERTION_FAILED: Unexpected function owner %', v_func_owner;
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        CROSS JOIN LATERAL pg_catalog.aclexplode(
            COALESCE(p.proacl, pg_catalog.acldefault('f', p.proowner))
        ) a
        WHERE p.oid = pg_catalog.to_regprocedure('public.fn_email_outbox_list_due_tenants(integer, integer)')
          AND a.grantee = 0
          AND a.privilege_type = 'EXECUTE'
    ) INTO v_public_can_exec;

    IF pg_catalog.pg_has_role(CURRENT_USER, 'audittrail_outbox_router', 'SET')
       OR pg_catalog.pg_has_role(CURRENT_USER, 'audittrail_outbox_router', 'USAGE') THEN
        RAISE EXCEPTION 'SECURITY_ASSERTION_FAILED: Executing role % retained SET or INHERIT/USAGE on audittrail_outbox_router', CURRENT_USER;
    END IF;

    IF v_public_can_exec
       OR pg_catalog.has_function_privilege('audittrail_readonly_auditor', 'public.fn_email_outbox_list_due_tenants(integer, integer)', 'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('audittrail_app', 'public.fn_email_outbox_list_due_tenants(integer, integer)', 'EXECUTE') THEN
        RAISE EXCEPTION 'SECURITY_ASSERTION_FAILED: Unexpected EXECUTE privileges on fn_email_outbox_list_due_tenants';
    END IF;
END $$;

COMMIT;

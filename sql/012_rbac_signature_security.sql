-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 012: CANONICAL RBAC CATALOG & SIGNATURE CHALLENGES
-- Version: 1.2.4 (PostgreSQL 18.6 Nullable ACL aclexplode() Fix)
-- Target: PostgreSQL 18.6
--
-- Scope:
--   1. Fail-closed preflight verifying core tables, roles, inherited role
--      privileges, default ACL hazards, exact SQL 005
--      `electronic_signatures_reauth_mechanism_check` constraint, and zero
--      conflicting pre-existing `permissions` catalog definitions.
--   2. Harden global `public.permissions` catalog (add `scope`: TENANT vs SYSTEM;
--      revoke runtime write privileges from `PUBLIC`, `audittrail_app`, auditor).
--   3. Enforce DB-level system-vs-tenant permission boundary trigger on
--      `public.role_permissions` (forbids SYSTEM / PLATFORM_* / SUPER_* codes
--      inside any tenant role).
--   4. Create private `public.migration_012_provenance` (ENABLE + FORCE RLS,
--      REVOKE ALL from runtime roles) and record exact provenance via
--      `INSERT ... ON CONFLICT DO NOTHING RETURNING` for inserted catalog
--      permissions and seed `role_permissions` mappings (SEC-012-08).
--   5. Create tenant-scoped `public.signature_reauth_challenges` table with:
--      - ENABLE + FORCE ROW LEVEL SECURITY
--      - Column-level INSERT privileges excluding lifecycle/audit columns (SEC-012-06)
--      - `BEFORE INSERT` guard requiring initial status='ACTIVE', failed_attempts=0,
--        consumed_at IS NULL, revoked_at IS NULL, consumed_xid IS NULL (SEC-012-06)
--      - Column-level UPDATE privileges excluding `updated_at`, `consumed_xid`,
--        and all immutable columns (SEC-012-09)
--      - `BEFORE UPDATE` state-machine & immutability trigger (`trg_01_sig_reauth_immutability`)
--        allowing ONLY ACTIVE -> {ACTIVE, CONSUMED, REVOKED, EXPIRED}, rejecting
--        terminal transitions, failed_attempts decrements, expired consumption,
--        invalid timestamps, and setting `consumed_xid = pg_catalog.pg_current_xact_id()`
--        while `trg_02_sig_reauth_updated_at` maintains `updated_at` (SEC-012-09).
--   6. Bind `public.electronic_signatures` via 7-column composite FK, extend
--      `electronic_signatures_reauth_mechanism_check` with `PASSWORD_STEP_UP`,
--      add `BEFORE INSERT` trigger requiring challenge to be `CONSUMED` inside the
--      exact same transaction (`consumed_xid = pg_current_xact_id()`) and unused
--      (SEC-012-07), and revoke `UPDATE`/`DELETE`/`TRUNCATE` + enforce signed-record
--      immutability on `public.electronic_signatures`.
--   7. Post-grant catalog assertion block verifying zero unintended table-level
--      UPDATE/DELETE/INSERT/TRUNCATE grants on `audittrail_app` or `PUBLIC`.
--
-- SAFETY: Execute ONLY inside an atomic DBA transaction (`postgres` or owner).
--         DO NOT execute without explicit approval.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. FAIL-CLOSED PREFLIGHT CHECKS
-- ============================================================================

DO $$
DECLARE
    v_oid REGCLASS;
    v_sig_check_def TEXT;
    v_has_scope_col BOOLEAN := FALSE;
    v_conflict RECORD;
    v_priv_role RECORD;
    v_def_acl RECORD;
BEGIN
    IF pg_catalog.to_regclass('public.organizations') IS NULL
       OR pg_catalog.to_regclass('public.users') IS NULL
       OR pg_catalog.to_regclass('public.roles') IS NULL
       OR pg_catalog.to_regclass('public.permissions') IS NULL
       OR pg_catalog.to_regclass('public.role_permissions') IS NULL
       OR pg_catalog.to_regclass('public.user_roles') IS NULL
       OR pg_catalog.to_regclass('public.approval_steps') IS NULL
       OR pg_catalog.to_regclass('public.electronic_signatures') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required core RBAC or approval/signature tables are missing';
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_set_updated_at()') IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required trigger function public.fn_set_updated_at() does not exist';
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_app')
       OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Required runtime/auditor database roles do not exist';
    END IF;

    -- Verify executing role holds SUPERUSER or BYPASSRLS so SECURITY DEFINER triggers
    -- (`fn_enforce_electronic_signature_reauth`) can inspect FORCE RLS tables safely
    IF NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_roles r
        WHERE r.rolname = CURRENT_USER
          AND (r.rolsuper OR r.rolbypassrls)
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Executing role % must hold SUPERUSER or BYPASSRLS for SECURITY DEFINER FORCE-RLS triggers', CURRENT_USER;
    END IF;

    -- Verify runtime/auditor roles do not hold or inherit SUPERUSER or BYPASSRLS
    FOR v_priv_role IN
        SELECT r.rolname, r.rolsuper, r.rolbypassrls
        FROM pg_catalog.pg_roles r
        WHERE r.rolname IN ('audittrail_app', 'audittrail_readonly_auditor')
          AND (
              r.rolsuper
              OR r.rolbypassrls
              OR EXISTS (
                  SELECT 1
                  FROM pg_catalog.pg_roles sup
                  WHERE (sup.rolsuper OR sup.rolbypassrls)
                    AND pg_catalog.pg_has_role(r.oid, sup.oid, 'USAGE')
              )
          )
    LOOP
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Role % directly holds or inherits SUPERUSER/BYPASSRLS privileges', v_priv_role.rolname;
    END LOOP;

    -- Verify pg_default_acl does not silently grant table write privileges on future public tables to PUBLIC or audittrail_app
    FOR v_def_acl IN
        SELECT
            pg_catalog.pg_get_userbyid(d.defaclrole) AS owner_role,
            a.privilege_type,
            CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee_name
        FROM pg_catalog.pg_default_acl d
        LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
        WHERE d.defaclobjtype = 'r'
          AND (d.defaclnamespace = 0 OR n.nspname = 'public')
          AND (
              a.grantee = 0
              OR a.grantee IN (
                  SELECT oid FROM pg_catalog.pg_roles
                  WHERE rolname IN ('audittrail_app', 'audittrail_readonly_auditor')
              )
          )
          AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN')
    LOOP
        RAISE WARNING 'PREFLIGHT_NOTICE: Default table ACL from % grants % to % (Migration 012 applies explicit REVOKE ALL)',
            v_def_acl.owner_role, v_def_acl.privilege_type, v_def_acl.grantee_name;
    END LOOP;

    IF pg_catalog.to_regclass('public.signature_reauth_challenges') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Table public.signature_reauth_challenges already exists';
    END IF;

    IF pg_catalog.to_regclass('public.migration_012_provenance') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Table public.migration_012_provenance already exists';
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_role_permission_scope()') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Function public.fn_enforce_role_permission_scope() already exists';
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_sig_reauth_insert()') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Function public.fn_enforce_sig_reauth_insert() already exists';
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_sig_reauth_immutability()') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Function public.fn_enforce_sig_reauth_immutability() already exists';
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_electronic_signature_reauth()') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Function public.fn_enforce_electronic_signature_reauth() already exists';
    END IF;

    IF pg_catalog.to_regprocedure('public.fn_enforce_electronic_signature_immutability()') IS NOT NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Function public.fn_enforce_electronic_signature_immutability() already exists';
    END IF;

    FOREACH v_oid IN ARRAY ARRAY[
        pg_catalog.to_regclass('public.idx_sig_reauth_org_user_step'),
        pg_catalog.to_regclass('public.idx_sig_reauth_lookup_hash')
    ]
    LOOP
        IF v_oid IS NOT NULL THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Conflicting index % already exists', v_oid;
        END IF;
    END LOOP;

    -- SEC-012-05: Verify exact SQL 005 CHECK constraint on public.electronic_signatures.reauth_mechanism
    SELECT pg_catalog.pg_get_constraintdef(c.oid)
    INTO v_sig_check_def
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'electronic_signatures'
      AND c.contype = 'c'
      AND c.conname = 'electronic_signatures_reauth_mechanism_check';

    IF v_sig_check_def IS NULL THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Expected SQL 005 constraint electronic_signatures_reauth_mechanism_check is missing';
    END IF;

    IF v_sig_check_def NOT LIKE '%MFA_TOTP%'
       OR v_sig_check_def NOT LIKE '%FIDO2_PASSKEY%'
       OR v_sig_check_def NOT LIKE '%ATLASSIAN_REAUTH_JWT%'
       OR v_sig_check_def LIKE '%PASSWORD_STEP_UP%' THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Unexpected definition for electronic_signatures_reauth_mechanism_check: %', v_sig_check_def;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_constraint c
        JOIN pg_catalog.pg_class t ON t.oid = c.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = t.relnamespace
        WHERE n.nspname = 'public'
          AND t.relname = 'electronic_signatures'
          AND c.contype = 'c'
          AND c.conname <> 'electronic_signatures_reauth_mechanism_check'
          AND pg_catalog.pg_get_constraintdef(c.oid) ILIKE '%reauth_mechanism%'
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Unexpected additional reauth_mechanism CHECK constraint exists on public.electronic_signatures';
    END IF;

    -- SEC-012-01: Pre-flight pre-existing permission catalog conflicts BEFORE altering/inserting
    SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'permissions'
          AND column_name = 'scope'
    ) INTO v_has_scope_col;

    IF v_has_scope_col THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Column scope already exists on public.permissions (unexpected prior state)';
    END IF;

    FOR v_conflict IN
        WITH canonical(code, module, scope, description) AS (
            VALUES
                ('user:read',              'USER',          'TENANT', 'View tenant users, tenant roles, and assigned permission codes'),
                ('user:manage',            'USER',          'TENANT', 'Activate or deactivate tenant users and manage tenant role assignments'),
                ('organization:read',      'ORGANIZATION',  'TENANT', 'View organization regulatory profile, retention settings, and tenant metrics'),
                ('organization:manage',    'ORGANIZATION',  'TENANT', 'Update organization regulatory metadata, FDA establishment ID, and ISO certifications'),
                ('evidence:read',          'EVIDENCE',      'TENANT', 'View controlled documents, download links, and SHA-256 checksum verification'),
                ('evidence:write',         'EVIDENCE',      'TENANT', 'Create controlled documents, append document versions, and request evidence upload URLs'),
                ('incident:read',          'INCIDENT',      'TENANT', 'View quality incidents, assignments, status history, and attached evidence'),
                ('incident:create',        'INCIDENT',      'TENANT', 'Create new quality incident and non-conformance records'),
                ('incident:write',         'INCIDENT',      'TENANT', 'Update incident records and assign quality investigators'),
                ('incident:transition',    'INCIDENT',      'TENANT', 'Transition incident workflow lifecycle statuses'),
                ('investigation:read',     'INVESTIGATION', 'TENANT', 'View investigation workspaces, 5-Whys, fishbone diagrams, and root causes'),
                ('investigation:write',    'INVESTIGATION', 'TENANT', 'Initiate investigations and author root-cause analysis findings'),
                ('capa:read',              'CAPA',          'TENANT', 'View CAPA records, action dependency graphs, and effectiveness reviews'),
                ('capa:write',             'CAPA',          'TENANT', 'Create CAPAs, manage CAPA action items, and record effectiveness reviews'),
                ('capa:approve',           'CAPA',          'TENANT', 'Approve CAPA plans and related quality disposition gates'),
                ('capa:close',             'CAPA',          'TENANT', 'Execute final gated CAPA closure'),
                ('approval:read',          'APPROVAL',      'TENANT', 'View pending and historical multi-step approval workflows'),
                ('approval:manage',        'APPROVAL',      'TENANT', 'Initiate approval workflows and define required approval steps'),
                ('approval:reject',        'APPROVAL',      'TENANT', 'Reject approval workflow steps with mandatory regulatory rationale'),
                ('signature:execute',      'SIGNATURE',     'TENANT', 'Initiate step-up re-authentication challenges and execute electronic signatures'),
                ('audit:read',             'AUDIT',         'TENANT', 'Query immutable audit ledger events and verify cryptographic hash chains'),
                ('analytics:read',         'ANALYTICS',     'TENANT', 'View quality compliance analytics dashboards and generated audit reports'),
                ('analytics:generate',     'ANALYTICS',     'TENANT', 'Generate new regulatory audit reports within the tenant'),
                ('ai:analyze',             'AI',            'TENANT', 'Invoke AI-assisted incident triage, historical similarity, RCA/CAPA drafts, and summaries'),
                ('ai:feedback',            'AI',            'TENANT', 'Record human review disposition and usefulness feedback on AI suggestions'),
                ('PLATFORM_TENANT_ADMIN',  'SYSTEM',        'SYSTEM', 'Global platform operator capability for tenant provisioning and lifecycle administration'),
                ('PLATFORM_SYSTEM_AUDIT',  'SYSTEM',        'SYSTEM', 'Global platform operator capability for infrastructure health and operational audit review')
        )
        SELECT p.code, p.module AS existing_module, c.module AS expected_module,
               p.description AS existing_desc, c.description AS expected_desc, c.scope AS expected_scope
        FROM public.permissions p
        JOIN canonical c ON c.code = p.code
        WHERE p.module IS DISTINCT FROM c.module
           OR COALESCE(p.description, '') IS DISTINCT FROM c.description
           OR c.scope <> 'TENANT'
    LOOP
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Pre-existing permission "%" conflicts with canonical catalog (existing module=%, canonical module=%, canonical scope=%)',
            v_conflict.code, v_conflict.existing_module, v_conflict.expected_module, v_conflict.expected_scope;
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM public.permissions p
        WHERE p.code ILIKE 'PLATFORM!_%' ESCAPE '!'
           OR p.code ILIKE 'SUPER!_%' ESCAPE '!'
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: Pre-existing PLATFORM_* or SUPER_* permission detected prior to scope column creation';
    END IF;
END $$;

-- ============================================================================
-- 2. HARDEN GLOBAL `public.permissions` CATALOG & ENFORCE TENANT/SYSTEM SPLIT
-- ============================================================================

ALTER TABLE public.permissions
    ADD COLUMN scope VARCHAR(20) NOT NULL DEFAULT 'TENANT'
        CHECK (scope IN ('TENANT', 'SYSTEM')),
    ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- SEC-012-11 & SEC-012-14: Revoke ALL privileges from PUBLIC and unsafe privileges (incl. TRIGGER/MAINTAIN) from runtime/auditor roles
REVOKE ALL ON public.permissions FROM PUBLIC;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON public.permissions
    FROM audittrail_app, audittrail_readonly_auditor;
GRANT SELECT ON public.permissions
    TO audittrail_app, audittrail_readonly_auditor;

-- Enforce at database level that SYSTEM/PLATFORM_*/SUPER_* permissions can never enter tenant role_permissions
CREATE FUNCTION public.fn_enforce_role_permission_scope()
RETURNS TRIGGER AS $$
DECLARE
    v_perm_scope VARCHAR(20);
    v_perm_code VARCHAR(100);
BEGIN
    SELECT p.scope, p.code
    INTO v_perm_scope, v_perm_code
    FROM public.permissions p
    WHERE p.id = NEW.permission_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'RBAC_VIOLATION: Referenced permission % does not exist', NEW.permission_id;
    END IF;

    IF v_perm_scope <> 'TENANT'
       OR v_perm_code ILIKE 'PLATFORM!_%' ESCAPE '!'
       OR v_perm_code ILIKE 'SUPER!_%' ESCAPE '!' THEN
        RAISE EXCEPTION 'RBAC_VIOLATION: System-level permission "%" (scope=%) cannot be granted in tenant role_permissions',
            v_perm_code, v_perm_scope;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

CREATE TRIGGER trg_enforce_role_permission_scope
BEFORE INSERT OR UPDATE ON public.role_permissions
FOR EACH ROW EXECUTE FUNCTION public.fn_enforce_role_permission_scope();

REVOKE ALL ON FUNCTION public.fn_enforce_role_permission_scope() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

-- ============================================================================
-- 3. PROVENANCE TABLE & CANONICAL PERMISSION CATALOG (SEC-012-01 & SEC-012-08)
-- ============================================================================

CREATE TABLE public.migration_012_provenance (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    artifact_kind VARCHAR(30) NOT NULL CHECK (artifact_kind IN ('PERMISSION', 'ROLE_PERMISSION')),
    organization_id UUID,
    role_id UUID,
    permission_id UUID NOT NULL,
    permission_code VARCHAR(100) NOT NULL,
    original_created_at TIMESTAMPTZ,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_m012_prov_kind CHECK (
        (artifact_kind = 'PERMISSION' AND organization_id IS NULL AND role_id IS NULL AND original_created_at IS NULL)
        OR (artifact_kind = 'ROLE_PERMISSION' AND organization_id IS NOT NULL AND role_id IS NOT NULL AND original_created_at IS NOT NULL)
    ),
    CONSTRAINT uq_m012_prov_target UNIQUE NULLS NOT DISTINCT (
        artifact_kind, organization_id, role_id, permission_id
    )
);

REVOKE ALL ON public.migration_012_provenance FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;
ALTER TABLE public.migration_012_provenance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.migration_012_provenance FORCE ROW LEVEL SECURITY;

WITH inserted_perms AS (
    INSERT INTO public.permissions (code, module, scope, description) VALUES
        ('user:read',              'USER',          'TENANT', 'View tenant users, tenant roles, and assigned permission codes'),
        ('user:manage',            'USER',          'TENANT', 'Activate or deactivate tenant users and manage tenant role assignments'),
        ('organization:read',      'ORGANIZATION',  'TENANT', 'View organization regulatory profile, retention settings, and tenant metrics'),
        ('organization:manage',    'ORGANIZATION',  'TENANT', 'Update organization regulatory metadata, FDA establishment ID, and ISO certifications'),
        ('evidence:read',          'EVIDENCE',      'TENANT', 'View controlled documents, download links, and SHA-256 checksum verification'),
        ('evidence:write',         'EVIDENCE',      'TENANT', 'Create controlled documents, append document versions, and request evidence upload URLs'),
        ('incident:read',          'INCIDENT',      'TENANT', 'View quality incidents, assignments, status history, and attached evidence'),
        ('incident:create',        'INCIDENT',      'TENANT', 'Create new quality incident and non-conformance records'),
        ('incident:write',         'INCIDENT',      'TENANT', 'Update incident records and assign quality investigators'),
        ('incident:transition',    'INCIDENT',      'TENANT', 'Transition incident workflow lifecycle statuses'),
        ('investigation:read',     'INVESTIGATION', 'TENANT', 'View investigation workspaces, 5-Whys, fishbone diagrams, and root causes'),
        ('investigation:write',    'INVESTIGATION', 'TENANT', 'Initiate investigations and author root-cause analysis findings'),
        ('capa:read',              'CAPA',          'TENANT', 'View CAPA records, action dependency graphs, and effectiveness reviews'),
        ('capa:write',             'CAPA',          'TENANT', 'Create CAPAs, manage CAPA action items, and record effectiveness reviews'),
        ('capa:approve',           'CAPA',          'TENANT', 'Approve CAPA plans and related quality disposition gates'),
        ('capa:close',             'CAPA',          'TENANT', 'Execute final gated CAPA closure'),
        ('approval:read',          'APPROVAL',      'TENANT', 'View pending and historical multi-step approval workflows'),
        ('approval:manage',        'APPROVAL',      'TENANT', 'Initiate approval workflows and define required approval steps'),
        ('approval:reject',        'APPROVAL',      'TENANT', 'Reject approval workflow steps with mandatory regulatory rationale'),
        ('signature:execute',      'SIGNATURE',     'TENANT', 'Initiate step-up re-authentication challenges and execute electronic signatures'),
        ('audit:read',             'AUDIT',         'TENANT', 'Query immutable audit ledger events and verify cryptographic hash chains'),
        ('analytics:read',         'ANALYTICS',     'TENANT', 'View quality compliance analytics dashboards and generated audit reports'),
        ('analytics:generate',     'ANALYTICS',     'TENANT', 'Generate new regulatory audit reports within the tenant'),
        ('ai:analyze',             'AI',            'TENANT', 'Invoke AI-assisted incident triage, historical similarity, RCA/CAPA drafts, and summaries'),
        ('ai:feedback',            'AI',            'TENANT', 'Record human review disposition and usefulness feedback on AI suggestions'),
        ('PLATFORM_TENANT_ADMIN',  'SYSTEM',        'SYSTEM', 'Global platform operator capability for tenant provisioning and lifecycle administration'),
        ('PLATFORM_SYSTEM_AUDIT',  'SYSTEM',        'SYSTEM', 'Global platform operator capability for infrastructure health and operational audit review')
    ON CONFLICT (code) DO NOTHING
    RETURNING id, code
)
INSERT INTO public.migration_012_provenance (artifact_kind, permission_id, permission_code)
SELECT 'PERMISSION', ip.id, ip.code
FROM inserted_perms ip;

-- ============================================================================
-- 4. LEAST-PRIVILEGE SEED ROLE MAPPING + COMPLETENESS + PROVENANCE (SEC-012-08 & SEC-012-15)
-- ============================================================================

DO $$
DECLARE
    v_seed_org UUID := 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';
    v_role_code TEXT;
    v_perm_code TEXT;
BEGIN
    PERFORM pg_catalog.set_config('app.current_organization_id', v_seed_org::TEXT, true);

    -- SEC-012-15 Step 1: Verify seed organization exists
    IF NOT EXISTS (SELECT 1 FROM public.organizations o WHERE o.id = v_seed_org) THEN
        RAISE EXCEPTION 'SEED_MAPPING_FAILED: Expected seed organization % does not exist in public.organizations', v_seed_org;
    END IF;

    -- SEC-012-15 Step 2: Verify all expected seed roles exist in seed organization
    FOREACH v_role_code IN ARRAY ARRAY['QUALITY_DIRECTOR', 'LEAD_INVESTIGATOR', 'QUALITY_ENGINEER']
    LOOP
        IF NOT EXISTS (
            SELECT 1
            FROM public.roles r
            WHERE r.organization_id = v_seed_org
              AND r.code = v_role_code
        ) THEN
            RAISE EXCEPTION 'SEED_MAPPING_FAILED: Expected role "%" does not exist in organization %', v_role_code, v_seed_org;
        END IF;
    END LOOP;

    -- SEC-012-15 Step 3: Verify all canonical TENANT permissions required by seed_targets exist
    FOR v_perm_code IN
        SELECT req.perm_code
        FROM (
            VALUES
                ('user:read'), ('organization:read'), ('evidence:read'), ('evidence:write'),
                ('incident:read'), ('incident:create'), ('incident:write'), ('incident:transition'),
                ('investigation:read'), ('investigation:write'), ('capa:read'), ('capa:write'),
                ('capa:approve'), ('capa:close'), ('approval:read'), ('approval:manage'),
                ('approval:reject'), ('signature:execute'), ('audit:read'), ('analytics:read'),
                ('analytics:generate'), ('ai:analyze'), ('ai:feedback')
        ) AS req(perm_code)
        LEFT JOIN public.permissions p
          ON p.code = req.perm_code
         AND p.scope = 'TENANT'
        WHERE p.id IS NULL
    LOOP
        RAISE EXCEPTION 'SEED_MAPPING_FAILED: Required canonical TENANT permission "%" is missing or not TENANT-scoped', v_perm_code;
    END LOOP;
END $$;

WITH seed_targets(role_code, perm_code) AS (
    VALUES
        ('QUALITY_DIRECTOR', 'user:read'),
        ('QUALITY_DIRECTOR', 'organization:read'),
        ('QUALITY_DIRECTOR', 'evidence:read'),
        ('QUALITY_DIRECTOR', 'incident:read'),
        ('QUALITY_DIRECTOR', 'incident:transition'),
        ('QUALITY_DIRECTOR', 'investigation:read'),
        ('QUALITY_DIRECTOR', 'capa:read'),
        ('QUALITY_DIRECTOR', 'capa:approve'),
        ('QUALITY_DIRECTOR', 'capa:close'),
        ('QUALITY_DIRECTOR', 'approval:read'),
        ('QUALITY_DIRECTOR', 'approval:manage'),
        ('QUALITY_DIRECTOR', 'approval:reject'),
        ('QUALITY_DIRECTOR', 'signature:execute'),
        ('QUALITY_DIRECTOR', 'audit:read'),
        ('QUALITY_DIRECTOR', 'analytics:read'),
        ('QUALITY_DIRECTOR', 'analytics:generate'),
        ('LEAD_INVESTIGATOR', 'evidence:read'),
        ('LEAD_INVESTIGATOR', 'evidence:write'),
        ('LEAD_INVESTIGATOR', 'incident:read'),
        ('LEAD_INVESTIGATOR', 'incident:create'),
        ('LEAD_INVESTIGATOR', 'incident:write'),
        ('LEAD_INVESTIGATOR', 'incident:transition'),
        ('LEAD_INVESTIGATOR', 'investigation:read'),
        ('LEAD_INVESTIGATOR', 'investigation:write'),
        ('LEAD_INVESTIGATOR', 'capa:read'),
        ('LEAD_INVESTIGATOR', 'capa:write'),
        ('LEAD_INVESTIGATOR', 'approval:read'),
        ('LEAD_INVESTIGATOR', 'analytics:read'),
        ('LEAD_INVESTIGATOR', 'ai:analyze'),
        ('LEAD_INVESTIGATOR', 'ai:feedback'),
        ('QUALITY_ENGINEER', 'evidence:read'),
        ('QUALITY_ENGINEER', 'evidence:write'),
        ('QUALITY_ENGINEER', 'incident:read'),
        ('QUALITY_ENGINEER', 'incident:create'),
        ('QUALITY_ENGINEER', 'incident:write'),
        ('QUALITY_ENGINEER', 'investigation:read'),
        ('QUALITY_ENGINEER', 'capa:read'),
        ('QUALITY_ENGINEER', 'capa:write'),
        ('QUALITY_ENGINEER', 'approval:read'),
        ('QUALITY_ENGINEER', 'ai:analyze'),
        ('QUALITY_ENGINEER', 'ai:feedback')
),
inserted_rp AS (
    INSERT INTO public.role_permissions (organization_id, role_id, permission_id)
    SELECT 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d'::UUID, r.id, p.id
    FROM seed_targets st
    JOIN public.roles r
      ON r.organization_id = 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d'::UUID
     AND r.code = st.role_code
    JOIN public.permissions p
      ON p.code = st.perm_code
     AND p.scope = 'TENANT'
    ON CONFLICT (role_id, permission_id) DO NOTHING
    RETURNING organization_id, role_id, permission_id, created_at
)
INSERT INTO public.migration_012_provenance (
    artifact_kind, organization_id, role_id, permission_id, permission_code, original_created_at
)
SELECT 'ROLE_PERMISSION', irp.organization_id, irp.role_id, irp.permission_id, p.code, irp.created_at
FROM inserted_rp irp
JOIN public.permissions p ON p.id = irp.permission_id;

-- SEC-012-15 Step 4: Fail-closed verification that all 41 expected seed role_permissions mappings exist
DO $$
DECLARE
    v_seed_org UUID := 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';
    v_missing RECORD;
    v_matched_count INTEGER := 0;
BEGIN
    WITH expected_seed(role_code, perm_code) AS (
        VALUES
            ('QUALITY_DIRECTOR', 'user:read'),
            ('QUALITY_DIRECTOR', 'organization:read'),
            ('QUALITY_DIRECTOR', 'evidence:read'),
            ('QUALITY_DIRECTOR', 'incident:read'),
            ('QUALITY_DIRECTOR', 'incident:transition'),
            ('QUALITY_DIRECTOR', 'investigation:read'),
            ('QUALITY_DIRECTOR', 'capa:read'),
            ('QUALITY_DIRECTOR', 'capa:approve'),
            ('QUALITY_DIRECTOR', 'capa:close'),
            ('QUALITY_DIRECTOR', 'approval:read'),
            ('QUALITY_DIRECTOR', 'approval:manage'),
            ('QUALITY_DIRECTOR', 'approval:reject'),
            ('QUALITY_DIRECTOR', 'signature:execute'),
            ('QUALITY_DIRECTOR', 'audit:read'),
            ('QUALITY_DIRECTOR', 'analytics:read'),
            ('QUALITY_DIRECTOR', 'analytics:generate'),
            ('LEAD_INVESTIGATOR', 'evidence:read'),
            ('LEAD_INVESTIGATOR', 'evidence:write'),
            ('LEAD_INVESTIGATOR', 'incident:read'),
            ('LEAD_INVESTIGATOR', 'incident:create'),
            ('LEAD_INVESTIGATOR', 'incident:write'),
            ('LEAD_INVESTIGATOR', 'incident:transition'),
            ('LEAD_INVESTIGATOR', 'investigation:read'),
            ('LEAD_INVESTIGATOR', 'investigation:write'),
            ('LEAD_INVESTIGATOR', 'capa:read'),
            ('LEAD_INVESTIGATOR', 'capa:write'),
            ('LEAD_INVESTIGATOR', 'approval:read'),
            ('LEAD_INVESTIGATOR', 'analytics:read'),
            ('LEAD_INVESTIGATOR', 'ai:analyze'),
            ('LEAD_INVESTIGATOR', 'ai:feedback'),
            ('QUALITY_ENGINEER', 'evidence:read'),
            ('QUALITY_ENGINEER', 'evidence:write'),
            ('QUALITY_ENGINEER', 'incident:read'),
            ('QUALITY_ENGINEER', 'incident:create'),
            ('QUALITY_ENGINEER', 'incident:write'),
            ('QUALITY_ENGINEER', 'investigation:read'),
            ('QUALITY_ENGINEER', 'capa:read'),
            ('QUALITY_ENGINEER', 'capa:write'),
            ('QUALITY_ENGINEER', 'approval:read'),
            ('QUALITY_ENGINEER', 'ai:analyze'),
            ('QUALITY_ENGINEER', 'ai:feedback')
    )
    SELECT es.role_code, es.perm_code
    INTO v_missing
    FROM expected_seed es
    LEFT JOIN public.roles r
      ON r.organization_id = v_seed_org
     AND r.code = es.role_code
    LEFT JOIN public.permissions p
      ON p.code = es.perm_code
     AND p.scope = 'TENANT'
    LEFT JOIN public.role_permissions rp
      ON rp.organization_id = v_seed_org
     AND rp.role_id = r.id
     AND rp.permission_id = p.id
    WHERE rp.role_id IS NULL
    LIMIT 1;

    IF FOUND THEN
        RAISE EXCEPTION 'SEED_MAPPING_FAILED: Expected seed role_permissions mapping (% -> %) is missing in organization %',
            v_missing.role_code, v_missing.perm_code, v_seed_org;
    END IF;

    WITH expected_seed(role_code, perm_code) AS (
        VALUES
            ('QUALITY_DIRECTOR', 'user:read'),
            ('QUALITY_DIRECTOR', 'organization:read'),
            ('QUALITY_DIRECTOR', 'evidence:read'),
            ('QUALITY_DIRECTOR', 'incident:read'),
            ('QUALITY_DIRECTOR', 'incident:transition'),
            ('QUALITY_DIRECTOR', 'investigation:read'),
            ('QUALITY_DIRECTOR', 'capa:read'),
            ('QUALITY_DIRECTOR', 'capa:approve'),
            ('QUALITY_DIRECTOR', 'capa:close'),
            ('QUALITY_DIRECTOR', 'approval:read'),
            ('QUALITY_DIRECTOR', 'approval:manage'),
            ('QUALITY_DIRECTOR', 'approval:reject'),
            ('QUALITY_DIRECTOR', 'signature:execute'),
            ('QUALITY_DIRECTOR', 'audit:read'),
            ('QUALITY_DIRECTOR', 'analytics:read'),
            ('QUALITY_DIRECTOR', 'analytics:generate'),
            ('LEAD_INVESTIGATOR', 'evidence:read'),
            ('LEAD_INVESTIGATOR', 'evidence:write'),
            ('LEAD_INVESTIGATOR', 'incident:read'),
            ('LEAD_INVESTIGATOR', 'incident:create'),
            ('LEAD_INVESTIGATOR', 'incident:write'),
            ('LEAD_INVESTIGATOR', 'incident:transition'),
            ('LEAD_INVESTIGATOR', 'investigation:read'),
            ('LEAD_INVESTIGATOR', 'investigation:write'),
            ('LEAD_INVESTIGATOR', 'capa:read'),
            ('LEAD_INVESTIGATOR', 'capa:write'),
            ('LEAD_INVESTIGATOR', 'approval:read'),
            ('LEAD_INVESTIGATOR', 'analytics:read'),
            ('LEAD_INVESTIGATOR', 'ai:analyze'),
            ('LEAD_INVESTIGATOR', 'ai:feedback'),
            ('QUALITY_ENGINEER', 'evidence:read'),
            ('QUALITY_ENGINEER', 'evidence:write'),
            ('QUALITY_ENGINEER', 'incident:read'),
            ('QUALITY_ENGINEER', 'incident:create'),
            ('QUALITY_ENGINEER', 'incident:write'),
            ('QUALITY_ENGINEER', 'investigation:read'),
            ('QUALITY_ENGINEER', 'capa:read'),
            ('QUALITY_ENGINEER', 'capa:write'),
            ('QUALITY_ENGINEER', 'approval:read'),
            ('QUALITY_ENGINEER', 'ai:analyze'),
            ('QUALITY_ENGINEER', 'ai:feedback')
    )
    SELECT pg_catalog.count(*)::int
    INTO v_matched_count
    FROM expected_seed es
    JOIN public.roles r
      ON r.organization_id = v_seed_org
     AND r.code = es.role_code
    JOIN public.permissions p
      ON p.code = es.perm_code
     AND p.scope = 'TENANT'
    JOIN public.role_permissions rp
      ON rp.organization_id = v_seed_org
     AND rp.role_id = r.id
     AND rp.permission_id = p.id;

    IF v_matched_count <> 41 THEN
        RAISE EXCEPTION 'SEED_MAPPING_FAILED: Expected exactly 41 canonical seed role_permissions mappings in %, found %',
            v_seed_org, v_matched_count;
    END IF;
END $$;

-- ============================================================================
-- 5. CRYPTOGRAPHIC SIGNATURE STEP-UP CHALLENGES TABLE
--    SEC-012-02: 7-column composite UNIQUE target for electronic_signatures
--    SEC-012-03 & SEC-012-09: Column-level UPDATE grant (no updated_at) +
--      BEFORE UPDATE state-machine & immutability trigger
--    SEC-012-06: Column-level INSERT grant + BEFORE INSERT initial-state guard
--    SEC-012-07: Server-managed `consumed_xid` binds consumption to same TX
-- ============================================================================

CREATE TABLE public.signature_reauth_challenges (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES public.organizations(id) ON DELETE RESTRICT,
    user_id UUID NOT NULL,
    approval_step_id UUID NOT NULL,
    purpose VARCHAR(40) NOT NULL DEFAULT 'APPROVAL_STEP_SIGNATURE' CHECK (
        purpose IN ('APPROVAL_STEP_SIGNATURE')
    ),
    target_entity_type VARCHAR(50) NOT NULL CHECK (
        target_entity_type IN ('INCIDENT', 'INVESTIGATION', 'CAPA')
    ),
    target_entity_id UUID NOT NULL,
    meaning_of_signature VARCHAR(50) NOT NULL CHECK (
        meaning_of_signature IN ('AUTHORED', 'REVIEWED', 'APPROVED', 'VERIFIED')
    ),
    reauth_mechanism VARCHAR(50) NOT NULL CHECK (
        reauth_mechanism IN ('PASSWORD_STEP_UP', 'MFA_TOTP', 'FIDO2_PASSKEY', 'ATLASSIAN_REAUTH_JWT')
    ),
    record_digest_sha256 CHAR(64) NOT NULL CHECK (record_digest_sha256 ~ '^[0-9a-f]{64}$'),
    challenge_token_hash CHAR(64) NOT NULL UNIQUE CHECK (challenge_token_hash ~ '^[0-9a-f]{64}$'),
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1 AND max_attempts <= 10),
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE' CHECK (
        status IN ('ACTIVE', 'CONSUMED', 'REVOKED', 'EXPIRED')
    ),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    consumed_xid xid8,
    revoked_at TIMESTAMPTZ,
    revoke_reason VARCHAR(100),
    issued_ip_address INET,
    consumed_ip_address INET,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_sig_reauth_user FOREIGN KEY (organization_id, user_id)
        REFERENCES public.users(organization_id, id) ON DELETE RESTRICT,
    CONSTRAINT fk_sig_reauth_step FOREIGN KEY (organization_id, approval_step_id)
        REFERENCES public.approval_steps(organization_id, id) ON DELETE RESTRICT,
    CONSTRAINT uq_sig_reauth_org_id UNIQUE (organization_id, id),
    -- Exact 7-column composite target referenced by electronic_signatures
    CONSTRAINT uq_sig_reauth_binding UNIQUE (
        organization_id,
        id,
        user_id,
        approval_step_id,
        meaning_of_signature,
        reauth_mechanism,
        record_digest_sha256
    ),
    CONSTRAINT chk_sig_reauth_expiry_after_create CHECK (expires_at > created_at),
    CONSTRAINT chk_sig_reauth_attempts_bounded CHECK (failed_attempts <= max_attempts),
    CONSTRAINT chk_sig_reauth_active_clears_ts CHECK (
        status <> 'ACTIVE' OR (
            consumed_at IS NULL
            AND consumed_xid IS NULL
            AND revoked_at IS NULL
            AND revoke_reason IS NULL
            AND consumed_ip_address IS NULL
        )
    ),
    CONSTRAINT chk_sig_reauth_consumed_requires_ts CHECK (
        status <> 'CONSUMED' OR (
            consumed_at IS NOT NULL
            AND consumed_xid IS NOT NULL
            AND revoked_at IS NULL
            AND revoke_reason IS NULL
        )
    ),
    CONSTRAINT chk_sig_reauth_revoked_requires_ts CHECK (
        status <> 'REVOKED' OR (
            revoked_at IS NOT NULL
            AND consumed_at IS NULL
            AND consumed_xid IS NULL
            AND consumed_ip_address IS NULL
        )
    ),
    CONSTRAINT chk_sig_reauth_expired_clears_ts CHECK (
        status <> 'EXPIRED' OR (
            consumed_at IS NULL
            AND consumed_xid IS NULL
            AND revoked_at IS NULL
            AND consumed_ip_address IS NULL
        )
    )
);

-- SEC-012-06: DB-enforced initial creation invariants (works even for table owner / direct INSERT)
CREATE FUNCTION public.fn_enforce_sig_reauth_insert()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.status IS DISTINCT FROM 'ACTIVE' THEN
        RAISE EXCEPTION 'CHALLENGE_INVALID_INITIAL_STATE: Initial challenge status must be ACTIVE, got "%"', NEW.status;
    END IF;

    IF NEW.failed_attempts IS DISTINCT FROM 0 THEN
        RAISE EXCEPTION 'CHALLENGE_INVALID_INITIAL_STATE: Initial failed_attempts must be 0, got %', NEW.failed_attempts;
    END IF;

    IF NEW.consumed_at IS NOT NULL
       OR NEW.consumed_xid IS NOT NULL
       OR NEW.revoked_at IS NOT NULL
       OR NEW.revoke_reason IS NOT NULL
       OR NEW.consumed_ip_address IS NOT NULL THEN
        RAISE EXCEPTION 'CHALLENGE_INVALID_INITIAL_STATE: Initial challenge cannot include consumed or revoked lifecycle metadata';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp;

CREATE TRIGGER trg_01_sig_reauth_insert_guard
BEFORE INSERT ON public.signature_reauth_challenges
FOR EACH ROW EXECUTE FUNCTION public.fn_enforce_sig_reauth_insert();

REVOKE ALL ON FUNCTION public.fn_enforce_sig_reauth_insert() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

-- SEC-012-03, SEC-012-09, SEC-012-12 & SEC-012-13:
-- DB-enforced challenge immutability, transition matrix, server timestamps & same-TX stamp
CREATE FUNCTION public.fn_enforce_sig_reauth_immutability()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.id IS DISTINCT FROM NEW.id
       OR OLD.organization_id IS DISTINCT FROM NEW.organization_id
       OR OLD.user_id IS DISTINCT FROM NEW.user_id
       OR OLD.approval_step_id IS DISTINCT FROM NEW.approval_step_id
       OR OLD.purpose IS DISTINCT FROM NEW.purpose
       OR OLD.target_entity_type IS DISTINCT FROM NEW.target_entity_type
       OR OLD.target_entity_id IS DISTINCT FROM NEW.target_entity_id
       OR OLD.meaning_of_signature IS DISTINCT FROM NEW.meaning_of_signature
       OR OLD.reauth_mechanism IS DISTINCT FROM NEW.reauth_mechanism
       OR OLD.record_digest_sha256 IS DISTINCT FROM NEW.record_digest_sha256
       OR OLD.challenge_token_hash IS DISTINCT FROM NEW.challenge_token_hash
       OR OLD.max_attempts IS DISTINCT FROM NEW.max_attempts
       OR OLD.expires_at IS DISTINCT FROM NEW.expires_at
       OR OLD.issued_ip_address IS DISTINCT FROM NEW.issued_ip_address
       OR OLD.created_at IS DISTINCT FROM NEW.created_at
       OR OLD.consumed_at IS DISTINCT FROM NEW.consumed_at
       OR OLD.consumed_xid IS DISTINCT FROM NEW.consumed_xid
       OR OLD.revoked_at IS DISTINCT FROM NEW.revoked_at
       OR OLD.updated_at IS DISTINCT FROM NEW.updated_at THEN
        RAISE EXCEPTION 'CHALLENGE_IMMUTABLE: Immutable challenge identity, binding, token hash, consumed_at, consumed_xid, revoked_at, or trigger-managed updated_at cannot be supplied or modified directly';
    END IF;

    -- Reject all terminal state transitions; only ACTIVE -> {ACTIVE, CONSUMED, REVOKED, EXPIRED} is allowed
    IF OLD.status IN ('CONSUMED', 'REVOKED', 'EXPIRED') THEN
        RAISE EXCEPTION 'CHALLENGE_IMMUTABLE: Terminal challenge status "%" cannot transition to "%"', OLD.status, NEW.status;
    END IF;

    IF OLD.status <> 'ACTIVE' OR NEW.status NOT IN ('ACTIVE', 'CONSUMED', 'REVOKED', 'EXPIRED') THEN
        RAISE EXCEPTION 'CHALLENGE_INVALID_TRANSITION: Invalid challenge transition from "%" to "%"', OLD.status, NEW.status;
    END IF;

    IF NEW.failed_attempts < OLD.failed_attempts THEN
        RAISE EXCEPTION 'CHALLENGE_IMMUTABLE: Challenge failed_attempts cannot decrease';
    END IF;

    IF NEW.failed_attempts > OLD.failed_attempts + 1 THEN
        RAISE EXCEPTION 'CHALLENGE_IMMUTABLE: failed_attempts can increment by at most 1 per verification attempt (old=%, new=%)',
            OLD.failed_attempts, NEW.failed_attempts;
    END IF;

    IF NEW.status = 'ACTIVE' THEN
        IF NEW.consumed_at IS NOT NULL OR NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL OR NEW.consumed_ip_address IS NOT NULL THEN
            RAISE EXCEPTION 'CHALLENGE_INVALID_TIMESTAMP: ACTIVE challenge cannot hold terminal timestamps or revocation/consumption metadata';
        END IF;
    ELSIF NEW.status = 'CONSUMED' THEN
        IF OLD.failed_attempts >= OLD.max_attempts OR NEW.failed_attempts IS DISTINCT FROM OLD.failed_attempts THEN
            RAISE EXCEPTION 'CHALLENGE_LOCKED: Cannot consume locked challenge or mutate failed_attempts during consumption';
        END IF;

        IF CURRENT_TIMESTAMP >= OLD.expires_at THEN
            RAISE EXCEPTION 'CHALLENGE_EXPIRED: Cannot consume expired signature re-authentication challenge';
        END IF;

        IF NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL THEN
            RAISE EXCEPTION 'CHALLENGE_INVALID_TIMESTAMP: CONSUMED challenge must clear revocation metadata';
        END IF;

        -- SEC-012-12: Generate authoritative database consumed_at + consumed_xid (never trust client/app timestamp)
        NEW.consumed_at := CURRENT_TIMESTAMP;
        NEW.consumed_xid := pg_catalog.pg_current_xact_id();
    ELSIF NEW.status = 'REVOKED' THEN
        IF NEW.consumed_at IS NOT NULL OR NEW.consumed_ip_address IS NOT NULL THEN
            RAISE EXCEPTION 'CHALLENGE_INVALID_TIMESTAMP: REVOKED challenge must clear consumption metadata';
        END IF;

        IF NEW.revoke_reason IS NULL OR pg_catalog.btrim(NEW.revoke_reason) = '' THEN
            RAISE EXCEPTION 'CHALLENGE_INVALID_TRANSITION: REVOKED transition requires a non-empty revoke_reason';
        END IF;

        -- Server-generated authoritative revocation timestamp
        NEW.revoked_at := CURRENT_TIMESTAMP;
    ELSIF NEW.status = 'EXPIRED' THEN
        -- SEC-012-13: Require actual database time >= expires_at before marking EXPIRED
        IF CURRENT_TIMESTAMP < OLD.expires_at THEN
            RAISE EXCEPTION 'CHALLENGE_NOT_EXPIRED: Cannot expire signature re-authentication challenge before expires_at (%)',
                OLD.expires_at;
        END IF;

        IF NEW.failed_attempts IS DISTINCT FROM OLD.failed_attempts THEN
            RAISE EXCEPTION 'CHALLENGE_IMMUTABLE: Cannot mutate failed_attempts during EXPIRED transition';
        END IF;

        IF NEW.consumed_at IS NOT NULL OR NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL OR NEW.consumed_ip_address IS NOT NULL THEN
            RAISE EXCEPTION 'CHALLENGE_INVALID_TIMESTAMP: EXPIRED challenge cannot populate consumption or revocation metadata';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp;

-- Alphabetical order ensures immutability/transition check runs before updated_at assignment
CREATE TRIGGER trg_01_sig_reauth_immutability
BEFORE UPDATE ON public.signature_reauth_challenges
FOR EACH ROW EXECUTE FUNCTION public.fn_enforce_sig_reauth_immutability();

CREATE TRIGGER trg_02_sig_reauth_updated_at
BEFORE UPDATE ON public.signature_reauth_challenges
FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

REVOKE ALL ON FUNCTION public.fn_enforce_sig_reauth_immutability() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

CREATE INDEX idx_sig_reauth_org_user_step
    ON public.signature_reauth_challenges (organization_id, user_id, approval_step_id, status, expires_at DESC);

CREATE INDEX idx_sig_reauth_lookup_hash
    ON public.signature_reauth_challenges (organization_id, challenge_token_hash)
    WHERE status = 'ACTIVE';

-- SEC-012-06, SEC-012-09 & SEC-012-12: Least-privilege column-level INSERT & UPDATE grants
-- Server-generated timestamps (created_at, updated_at, consumed_at, revoked_at) & consumed_xid excluded
REVOKE ALL ON public.signature_reauth_challenges FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;
GRANT SELECT ON public.signature_reauth_challenges TO audittrail_app;
GRANT INSERT (
    organization_id,
    user_id,
    approval_step_id,
    purpose,
    target_entity_type,
    target_entity_id,
    meaning_of_signature,
    reauth_mechanism,
    record_digest_sha256,
    challenge_token_hash,
    max_attempts,
    expires_at,
    issued_ip_address
) ON public.signature_reauth_challenges TO audittrail_app;
GRANT UPDATE (
    failed_attempts,
    status,
    revoke_reason,
    consumed_ip_address
) ON public.signature_reauth_challenges TO audittrail_app;

ALTER TABLE public.signature_reauth_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.signature_reauth_challenges FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation_policy ON public.signature_reauth_challenges
    FOR ALL
    TO audittrail_app
    USING (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::UUID)
    WITH CHECK (organization_id = NULLIF(pg_catalog.current_setting('app.current_organization_id', true), '')::UUID);

-- ============================================================================
-- 6. COMPOSITE BINDING & CONSUMED-CHALLENGE ENFORCEMENT ON `electronic_signatures`
--    (SEC-012-02, SEC-012-05, SEC-012-07)
-- ============================================================================

ALTER TABLE public.electronic_signatures
    DROP CONSTRAINT electronic_signatures_reauth_mechanism_check,
    ADD COLUMN reauth_challenge_id UUID,
    ADD CONSTRAINT chk_electronic_signatures_reauth_mechanism CHECK (
        reauth_mechanism IN ('PASSWORD_STEP_UP', 'MFA_TOTP', 'FIDO2_PASSKEY', 'ATLASSIAN_REAUTH_JWT')
    ),
    ADD CONSTRAINT chk_electronic_signatures_stepup_requires_challenge CHECK (
        reauth_mechanism <> 'PASSWORD_STEP_UP' OR reauth_challenge_id IS NOT NULL
    ),
    ADD CONSTRAINT uq_electronic_signatures_reauth_challenge UNIQUE (reauth_challenge_id),
    ADD CONSTRAINT fk_signatures_reauth_challenge FOREIGN KEY (
        organization_id,
        reauth_challenge_id,
        signer_id,
        approval_step_id,
        meaning_of_signature,
        reauth_mechanism,
        record_digest_sha256
    ) REFERENCES public.signature_reauth_challenges (
        organization_id,
        id,
        user_id,
        approval_step_id,
        meaning_of_signature,
        reauth_mechanism,
        record_digest_sha256
    ) ON DELETE RESTRICT;

-- SEC-012-07: Enforce at DB level that any challenge-backed or PASSWORD_STEP_UP signature
-- references a CONSUMED challenge consumed within the SAME transaction, matching all fields,
-- and never previously used. Preserves non-step-up flows when reauth_challenge_id IS NULL.
CREATE FUNCTION public.fn_enforce_electronic_signature_reauth()
RETURNS TRIGGER AS $$
DECLARE
    v_challenge RECORD;
BEGIN
    IF NEW.reauth_mechanism = 'PASSWORD_STEP_UP' AND NEW.reauth_challenge_id IS NULL THEN
        RAISE EXCEPTION 'SIGNATURE_REAUTH_FAILED: PASSWORD_STEP_UP signature requires reauth_challenge_id';
    END IF;

    IF NEW.reauth_challenge_id IS NULL THEN
        RETURN NEW;
    END IF;

    SELECT
        c.id,
        c.organization_id,
        c.user_id,
        c.approval_step_id,
        c.meaning_of_signature,
        c.reauth_mechanism,
        c.record_digest_sha256,
        c.status,
        c.consumed_at,
        c.consumed_xid
    INTO v_challenge
    FROM public.signature_reauth_challenges c
    WHERE c.organization_id = NEW.organization_id
      AND c.id = NEW.reauth_challenge_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'SIGNATURE_REAUTH_FAILED: Signature re-authentication challenge % not found in organization %',
            NEW.reauth_challenge_id, NEW.organization_id;
    END IF;

    IF v_challenge.status <> 'CONSUMED' OR v_challenge.consumed_at IS NULL THEN
        RAISE EXCEPTION 'SIGNATURE_REAUTH_FAILED: Challenge % must be CONSUMED before electronic signature insertion (status=%)',
            NEW.reauth_challenge_id, v_challenge.status;
    END IF;

    IF v_challenge.consumed_xid IS DISTINCT FROM pg_catalog.pg_current_xact_id() THEN
        RAISE EXCEPTION 'SIGNATURE_REAUTH_FAILED: Challenge % must be consumed within the same database transaction as signature insertion',
            NEW.reauth_challenge_id;
    END IF;

    IF v_challenge.user_id IS DISTINCT FROM NEW.signer_id
       OR v_challenge.approval_step_id IS DISTINCT FROM NEW.approval_step_id
       OR v_challenge.meaning_of_signature IS DISTINCT FROM NEW.meaning_of_signature
       OR v_challenge.reauth_mechanism IS DISTINCT FROM NEW.reauth_mechanism
       OR v_challenge.record_digest_sha256 IS DISTINCT FROM NEW.record_digest_sha256 THEN
        RAISE EXCEPTION 'SIGNATURE_REAUTH_MISMATCH: Signature payload does not match challenge % binding',
            NEW.reauth_challenge_id;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM public.electronic_signatures es
        WHERE es.reauth_challenge_id = NEW.reauth_challenge_id
    ) THEN
        RAISE EXCEPTION 'SIGNATURE_REAUTH_REUSE: Re-authentication challenge % has already been consumed by a signature',
            NEW.reauth_challenge_id;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp;

CREATE TRIGGER trg_enforce_electronic_signature_reauth
BEFORE INSERT ON public.electronic_signatures
FOR EACH ROW EXECUTE FUNCTION public.fn_enforce_electronic_signature_reauth();

REVOKE ALL ON FUNCTION public.fn_enforce_electronic_signature_reauth() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

-- Protect 21 CFR Part 11 signed records from post-insertion modification/deletion
CREATE FUNCTION public.fn_enforce_electronic_signature_immutability()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'REGULATORY_VIOLATION_21CFR11: Modification or deletion of electronic_signatures records is prohibited';
END;
$$ LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp;

CREATE TRIGGER trg_enforce_electronic_signature_immutability
BEFORE UPDATE OR DELETE ON public.electronic_signatures
FOR EACH ROW EXECUTE FUNCTION public.fn_enforce_electronic_signature_immutability();

REVOKE ALL ON FUNCTION public.fn_enforce_electronic_signature_immutability() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;

-- SEC-012-11 & SEC-012-14: Revoke ALL from PUBLIC and unsafe privileges (incl. TRIGGER/MAINTAIN) while preserving direct runtime/auditor access
REVOKE ALL ON public.electronic_signatures FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON public.electronic_signatures
    FROM audittrail_app, audittrail_readonly_auditor;
REVOKE INSERT ON public.electronic_signatures
    FROM audittrail_readonly_auditor;
GRANT SELECT, INSERT ON public.electronic_signatures TO audittrail_app;
GRANT SELECT ON public.electronic_signatures TO audittrail_readonly_auditor;

-- ============================================================================
-- 7. POST-GRANT EFFECTIVE PRIVILEGE VERIFICATION (SEC-012-10 & SEC-012-14)
--    Uses has_table_privilege for table-level privileges (SELECT, INSERT, UPDATE,
--    DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN) and
--    has_any_column_privilege / has_column_privilege ONLY for valid column
--    privileges (SELECT, INSERT, UPDATE, REFERENCES).
-- ============================================================================

DO $$
DECLARE
    v_col TEXT;
    v_pub_priv RECORD;
    v_tbl_priv RECORD;
    v_fn_priv RECORD;
BEGIN
    -- 7A. Explicit direct/inherited/PUBLIC table ACL scan via aclexplode(relacl)
    FOR v_tbl_priv IN
        SELECT
            c.relname,
            a.privilege_type,
            CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS via_role
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
        WHERE n.nspname = 'public'
          AND c.relname IN ('signature_reauth_challenges', 'migration_012_provenance', 'permissions', 'electronic_signatures')
          AND (
              (
                  (
                      (c.relname = 'signature_reauth_challenges' AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'))
                      OR (c.relname = 'migration_012_provenance' AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'))
                      OR (c.relname = 'permissions' AND a.privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'))
                      OR (c.relname = 'electronic_signatures' AND a.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'))
                  )
                  AND (
                      a.grantee = 0
                      OR pg_catalog.pg_has_role('audittrail_app', a.grantee, 'USAGE')
                      OR pg_catalog.pg_has_role('audittrail_readonly_auditor', a.grantee, 'USAGE')
                  )
              )
              OR (
                  c.relname IN ('signature_reauth_challenges', 'permissions')
                  AND a.privilege_type = 'SELECT'
                  AND (
                      a.grantee = 0
                      OR (c.relname = 'signature_reauth_challenges' AND pg_catalog.pg_has_role('audittrail_readonly_auditor', a.grantee, 'USAGE'))
                  )
              )
              OR (
                  c.relname = 'electronic_signatures'
                  AND a.privilege_type = 'INSERT'
                  AND (
                      a.grantee = 0
                      OR pg_catalog.pg_has_role('audittrail_readonly_auditor', a.grantee, 'USAGE')
                  )
              )
          )
    LOOP
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: Unexpected table-level % on public.% reachable via %',
            v_tbl_priv.privilege_type, v_tbl_priv.relname, v_tbl_priv.via_role;
    END LOOP;

    -- 7B. Separate effective checks for `audittrail_app` (direct + inherited + PUBLIC)
    -- `signature_reauth_challenges`: table SELECT=TRUE; table INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN=FALSE
    IF NOT pg_catalog.has_table_privilege('audittrail_app', 'public.signature_reauth_challenges', 'SELECT') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app lacks required SELECT on public.signature_reauth_challenges';
    END IF;
    IF pg_catalog.has_table_privilege('audittrail_app', 'public.signature_reauth_challenges', 'INSERT')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.signature_reauth_challenges', 'UPDATE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.signature_reauth_challenges', 'DELETE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.signature_reauth_challenges', 'TRUNCATE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.signature_reauth_challenges', 'REFERENCES')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.signature_reauth_challenges', 'TRIGGER')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.signature_reauth_challenges', 'MAINTAIN') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app retains unintended table-level write/REFERENCES/TRIGGER/MAINTAIN on public.signature_reauth_challenges';
    END IF;
    IF pg_catalog.has_any_column_privilege('audittrail_app', 'public.signature_reauth_challenges', 'REFERENCES') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app retains unexpected REFERENCES privilege on public.signature_reauth_challenges';
    END IF;

    -- `electronic_signatures`: app SELECT+INSERT=TRUE; UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN=FALSE
    IF NOT pg_catalog.has_table_privilege('audittrail_app', 'public.electronic_signatures', 'SELECT')
       OR NOT pg_catalog.has_table_privilege('audittrail_app', 'public.electronic_signatures', 'INSERT') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app lacks required SELECT/INSERT on public.electronic_signatures';
    END IF;
    IF pg_catalog.has_table_privilege('audittrail_app', 'public.electronic_signatures', 'UPDATE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.electronic_signatures', 'DELETE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.electronic_signatures', 'TRUNCATE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.electronic_signatures', 'REFERENCES')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.electronic_signatures', 'TRIGGER')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.electronic_signatures', 'MAINTAIN')
       OR pg_catalog.has_any_column_privilege('audittrail_app', 'public.electronic_signatures', 'UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app retains unintended UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN privilege on public.electronic_signatures';
    END IF;

    -- `permissions`: app SELECT=TRUE; INSERT/UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN=FALSE
    IF NOT pg_catalog.has_table_privilege('audittrail_app', 'public.permissions', 'SELECT') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app lacks required SELECT on public.permissions';
    END IF;
    IF pg_catalog.has_table_privilege('audittrail_app', 'public.permissions', 'INSERT')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.permissions', 'UPDATE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.permissions', 'DELETE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.permissions', 'TRUNCATE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.permissions', 'REFERENCES')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.permissions', 'TRIGGER')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.permissions', 'MAINTAIN')
       OR pg_catalog.has_any_column_privilege('audittrail_app', 'public.permissions', 'INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app retains unintended write/REFERENCES/TRIGGER/MAINTAIN privilege on public.permissions';
    END IF;

    -- `migration_012_provenance`: zero access for audittrail_app (table + column)
    IF pg_catalog.has_table_privilege('audittrail_app', 'public.migration_012_provenance', 'SELECT')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.migration_012_provenance', 'INSERT')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.migration_012_provenance', 'UPDATE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.migration_012_provenance', 'DELETE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.migration_012_provenance', 'TRUNCATE')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.migration_012_provenance', 'REFERENCES')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.migration_012_provenance', 'TRIGGER')
       OR pg_catalog.has_table_privilege('audittrail_app', 'public.migration_012_provenance', 'MAINTAIN')
       OR pg_catalog.has_any_column_privilege('audittrail_app', 'public.migration_012_provenance', 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app has unexpected privilege on public.migration_012_provenance';
    END IF;

    -- 7C. Separate effective checks for `audittrail_readonly_auditor`
    -- `signature_reauth_challenges`: zero access
    IF pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'SELECT')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'INSERT')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'UPDATE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'DELETE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'TRUNCATE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'REFERENCES')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'TRIGGER')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'MAINTAIN')
       OR pg_catalog.has_any_column_privilege('audittrail_readonly_auditor', 'public.signature_reauth_challenges', 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_readonly_auditor holds unexpected privilege on public.signature_reauth_challenges';
    END IF;

    -- `migration_012_provenance`: zero access
    IF pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'SELECT')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'INSERT')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'UPDATE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'DELETE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'TRUNCATE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'REFERENCES')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'TRIGGER')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'MAINTAIN')
       OR pg_catalog.has_any_column_privilege('audittrail_readonly_auditor', 'public.migration_012_provenance', 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_readonly_auditor holds unexpected privilege on public.migration_012_provenance';
    END IF;

    -- `permissions`: auditor SELECT only
    IF NOT pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.permissions', 'SELECT') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_readonly_auditor lacks SELECT on public.permissions';
    END IF;
    IF pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.permissions', 'INSERT')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.permissions', 'UPDATE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.permissions', 'DELETE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.permissions', 'TRUNCATE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.permissions', 'REFERENCES')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.permissions', 'TRIGGER')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.permissions', 'MAINTAIN')
       OR pg_catalog.has_any_column_privilege('audittrail_readonly_auditor', 'public.permissions', 'INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_readonly_auditor retains unintended write/REFERENCES/TRIGGER/MAINTAIN privilege on public.permissions';
    END IF;

    -- `electronic_signatures`: auditor SELECT only
    IF NOT pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'SELECT') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_readonly_auditor lacks SELECT on public.electronic_signatures';
    END IF;
    IF pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'INSERT')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'UPDATE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'DELETE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'TRUNCATE')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'REFERENCES')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'TRIGGER')
       OR pg_catalog.has_table_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'MAINTAIN')
       OR pg_catalog.has_any_column_privilege('audittrail_readonly_auditor', 'public.electronic_signatures', 'INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_readonly_auditor retains unintended write/REFERENCES/TRIGGER/MAINTAIN privilege on public.electronic_signatures';
    END IF;

    -- 7D. Exact allowed & forbidden column grants on `public.signature_reauth_challenges` for `audittrail_app`
    FOREACH v_col IN ARRAY ARRAY[
        'organization_id', 'user_id', 'approval_step_id', 'purpose',
        'target_entity_type', 'target_entity_id', 'meaning_of_signature',
        'reauth_mechanism', 'record_digest_sha256', 'challenge_token_hash',
        'max_attempts', 'expires_at', 'issued_ip_address'
    ]
    LOOP
        IF NOT pg_catalog.has_column_privilege('audittrail_app', 'public.signature_reauth_challenges', v_col, 'INSERT') THEN
            RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app lacks required INSERT privilege on allowed column % of signature_reauth_challenges', v_col;
        END IF;
    END LOOP;

    FOREACH v_col IN ARRAY ARRAY[
        'id', 'status', 'failed_attempts', 'consumed_at', 'consumed_xid',
        'revoked_at', 'revoke_reason', 'consumed_ip_address', 'created_at', 'updated_at'
    ]
    LOOP
        IF pg_catalog.has_column_privilege('audittrail_app', 'public.signature_reauth_challenges', v_col, 'INSERT') THEN
            RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app can unexpectedly INSERT column % on signature_reauth_challenges', v_col;
        END IF;
    END LOOP;

    FOREACH v_col IN ARRAY ARRAY[
        'failed_attempts', 'status', 'revoke_reason', 'consumed_ip_address'
    ]
    LOOP
        IF NOT pg_catalog.has_column_privilege('audittrail_app', 'public.signature_reauth_challenges', v_col, 'UPDATE') THEN
            RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app lacks required UPDATE privilege on allowed column % of signature_reauth_challenges', v_col;
        END IF;
    END LOOP;

    FOREACH v_col IN ARRAY ARRAY[
        'id', 'organization_id', 'user_id', 'approval_step_id', 'purpose',
        'target_entity_type', 'target_entity_id', 'meaning_of_signature',
        'reauth_mechanism', 'record_digest_sha256', 'challenge_token_hash',
        'max_attempts', 'expires_at', 'consumed_at', 'consumed_xid',
        'revoked_at', 'issued_ip_address', 'created_at', 'updated_at'
    ]
    LOOP
        IF pg_catalog.has_column_privilege('audittrail_app', 'public.signature_reauth_challenges', v_col, 'UPDATE') THEN
            RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: audittrail_app can unexpectedly UPDATE column % on signature_reauth_challenges', v_col;
        END IF;
    END LOOP;

    -- 7E. Separate `PUBLIC` pseudo-role checks (table ACL + column attacl + function proacl)
    -- Pass nullable ACL columns directly to STRICT pg_catalog.aclexplode() so NULL ACLs yield 0 rows cleanly
    FOR v_pub_priv IN
        SELECT c.relname, NULL::TEXT AS attname, a.privilege_type
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
        WHERE n.nspname = 'public'
          AND c.relname IN ('signature_reauth_challenges', 'migration_012_provenance', 'permissions', 'electronic_signatures')
          AND a.grantee = 0
        UNION ALL
        SELECT c.relname, col.attname::TEXT, a.privilege_type
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_attribute col ON col.attrelid = c.oid AND col.attnum > 0 AND NOT col.attisdropped
        CROSS JOIN LATERAL pg_catalog.aclexplode(col.attacl) a
        WHERE n.nspname = 'public'
          AND c.relname IN ('signature_reauth_challenges', 'migration_012_provenance', 'permissions', 'electronic_signatures')
          AND a.grantee = 0
    LOOP
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: PUBLIC holds unexpected % grant on public.%(%)',
            v_pub_priv.privilege_type, v_pub_priv.relname, COALESCE(v_pub_priv.attname, '*');
    END LOOP;

    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
              'fn_enforce_role_permission_scope',
              'fn_enforce_sig_reauth_insert',
              'fn_enforce_sig_reauth_immutability',
              'fn_enforce_electronic_signature_reauth',
              'fn_enforce_electronic_signature_immutability'
          )
          AND (
              p.proacl IS NULL
              OR pg_catalog.has_function_privilege('audittrail_app', p.oid, 'EXECUTE')
              OR pg_catalog.has_function_privilege('audittrail_readonly_auditor', p.oid, 'EXECUTE')
          )
    ) THEN
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: Migration 012 trigger function retains default/runtime/auditor EXECUTE privilege';
    END IF;

    FOR v_fn_priv IN
        SELECT p.proname,
               CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee_name
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
        WHERE n.nspname = 'public'
          AND p.proname IN (
              'fn_enforce_role_permission_scope',
              'fn_enforce_sig_reauth_insert',
              'fn_enforce_sig_reauth_immutability',
              'fn_enforce_electronic_signature_reauth',
              'fn_enforce_electronic_signature_immutability'
          )
          AND a.privilege_type = 'EXECUTE'
          AND (
              a.grantee = 0
              OR pg_catalog.pg_has_role('audittrail_app', a.grantee, 'USAGE')
              OR pg_catalog.pg_has_role('audittrail_readonly_auditor', a.grantee, 'USAGE')
          )
    LOOP
        RAISE EXCEPTION 'PRIVILEGE_AUDIT_FAILED: Unexpected EXECUTE privilege on public.%() reachable by %',
            v_fn_priv.proname, v_fn_priv.grantee_name;
    END LOOP;
END $$;

COMMIT;

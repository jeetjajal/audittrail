-- ============================================================================
-- AUDITTRAIL AI — RENDER STAGING BOOTSTRAP (NO SUPERUSER / NO BYPASSRLS)
-- Target Database: audittrail_staging ONLY
-- Safety:
--   - Aborts immediately if current_database() <> 'audittrail_staging'
--   - Does NOT require SUPERUSER or BYPASSRLS
--   - Creates least-privilege roles without hardcoded passwords
--     (Set LOGIN passwords out-of-band via psql -v or Render DBA session)
-- ============================================================================

BEGIN;

DO $$
DECLARE
    v_can_create_role BOOLEAN;
BEGIN
    IF pg_catalog.current_database() <> 'audittrail_staging' THEN
        RAISE EXCEPTION 'ABORT: Refusing to run staging bootstrap on database %', pg_catalog.current_database();
    END IF;

    SELECT r.rolcreaterole
    INTO v_can_create_role
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = CURRENT_USER;

    -- 1. Verify required extensions are installed or creatable
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pgcrypto') THEN
        RAISE NOTICE 'Extension pgcrypto not yet installed; 001_extensions.sql will attempt CREATE EXTENSION';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'vector') THEN
        RAISE NOTICE 'Extension vector not yet installed; verify pgvector availability on Render PostgreSQL';
    END IF;

    -- 2. Provision least-privilege roles (NOSUPERUSER, NOBYPASSRLS)
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_app') THEN
        IF NOT v_can_create_role THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Role audittrail_app missing and % lacks CREATEROLE', CURRENT_USER;
        END IF;
        CREATE ROLE audittrail_app
            WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_readonly_auditor') THEN
        IF NOT v_can_create_role THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Role audittrail_readonly_auditor missing and % lacks CREATEROLE', CURRENT_USER;
        END IF;
        CREATE ROLE audittrail_readonly_auditor
            WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_tenant_lookup_owner') THEN
        IF NOT v_can_create_role THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Role audittrail_tenant_lookup_owner missing and % lacks CREATEROLE', CURRENT_USER;
        END IF;
        CREATE ROLE audittrail_tenant_lookup_owner
            WITH NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'audittrail_outbox_router') THEN
        IF NOT v_can_create_role THEN
            RAISE EXCEPTION 'PREFLIGHT_FAILED: Role audittrail_outbox_router missing and % lacks CREATEROLE', CURRENT_USER;
        END IF;
        CREATE ROLE audittrail_outbox_router
            WITH NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
    END IF;

    -- Fail closed if any pre-existing role holds unsafe elevated attributes
    IF EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles
        WHERE rolname IN (
            'audittrail_app',
            'audittrail_readonly_auditor',
            'audittrail_tenant_lookup_owner',
            'audittrail_outbox_router'
        )
          AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
    ) THEN
        RAISE EXCEPTION 'PREFLIGHT_FAILED: One or more staging roles hold unsafe cluster/RLS privileges';
    END IF;
END $$;

-- Harden schema public: prevent PUBLIC from creating objects
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO audittrail_app, audittrail_readonly_auditor;

COMMIT;

-- ============================================================================
-- AUDITTRAIL AI — MIGRATION 010: DUAL AUTHENTICATION (3LO + EMAIL/PASSWORD)
-- Version: 2.2.0
-- Security: Preserves FORCE ROW LEVEL SECURITY across all tenant tables
--           Adds narrow SECURITY DEFINER pre-auth identity lookup functions
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. MINIMAL RELAXATION OF CORE IDENTITY TABLES FOR STANDALONE SAAS TENANTS
-- ============================================================================

-- Allow standalone organizations without Jira Cloud IDs while keeping uniqueness for Jira orgs
ALTER TABLE organizations
    ALTER COLUMN atlassian_cloud_id DROP NOT NULL,
    ALTER COLUMN atlassian_installation_id DROP NOT NULL;

-- Allow standalone email/password users without Atlassian Account IDs
ALTER TABLE users
    ALTER COLUMN atlassian_account_id DROP NOT NULL,
    ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS auth_primary_method VARCHAR(30) NOT NULL DEFAULT 'FORGE'
        CHECK (auth_primary_method IN ('FORGE', 'ATLASSIAN_3LO', 'EMAIL_PASSWORD')),
    ADD COLUMN IF NOT EXISTS last_login_at TIMESTAMPTZ;

-- ============================================================================
-- 2. AUTHENTICATION CREDENTIAL, OAUTH, SESSION & TOKEN TABLES
-- ============================================================================

-- Table 39: External OAuth Account Mapping (Atlassian 3LO)
CREATE TABLE IF NOT EXISTS user_oauth_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    user_id UUID NOT NULL,
    provider VARCHAR(30) NOT NULL CHECK (provider IN ('ATLASSIAN')),
    provider_account_id VARCHAR(255) NOT NULL,
    provider_cloud_id VARCHAR(255),
    email_at_provider VARCHAR(255),
    last_authenticated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_oauth_accounts_user FOREIGN KEY (organization_id, user_id)
        REFERENCES users(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_oauth_provider_account_org UNIQUE (provider, provider_account_id, organization_id),
    CONSTRAINT uq_user_oauth_accounts_org_id UNIQUE (organization_id, id)
);

CREATE OR REPLACE TRIGGER trg_user_oauth_accounts_updated_at
BEFORE UPDATE ON user_oauth_accounts
FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

-- Table 40: Argon2id Password Credentials (Standalone SaaS Login)
CREATE TABLE IF NOT EXISTS user_password_credentials (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    user_id UUID NOT NULL,
    email VARCHAR(255) NOT NULL,
    password_hash TEXT NOT NULL,
    hash_algorithm VARCHAR(30) NOT NULL DEFAULT 'argon2id' CHECK (hash_algorithm IN ('argon2id')),
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
    locked_until TIMESTAMPTZ,
    password_updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_pw_cred_user FOREIGN KEY (organization_id, user_id)
        REFERENCES users(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_pw_cred_org_user UNIQUE (organization_id, user_id),
    CONSTRAINT uq_user_password_credentials_org_id UNIQUE (organization_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_pw_cred_email_lower
    ON user_password_credentials (LOWER(email));

CREATE OR REPLACE TRIGGER trg_user_password_credentials_updated_at
BEFORE UPDATE ON user_password_credentials
FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

-- Table 41: Rotated Refresh Token Sessions (Supports Reuse Detection & Instant Revocation)
CREATE TABLE IF NOT EXISTS refresh_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    user_id UUID NOT NULL,
    family_id UUID NOT NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    auth_method VARCHAR(30) NOT NULL CHECK (auth_method IN ('ATLASSIAN_3LO', 'EMAIL_PASSWORD')),
    user_agent TEXT,
    ip_address INET,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    revoke_reason VARCHAR(100),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_refresh_sessions_user FOREIGN KEY (organization_id, user_id)
        REFERENCES users(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_refresh_sessions_org_id UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_refresh_sessions_org_user
    ON refresh_sessions (organization_id, user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_sessions_org_family
    ON refresh_sessions (organization_id, family_id);

-- Table 42: Hashed Single-Use Email Verification & Password Reset Tokens
CREATE TABLE IF NOT EXISTS auth_action_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    user_id UUID NOT NULL,
    token_type VARCHAR(30) NOT NULL CHECK (token_type IN ('EMAIL_VERIFY', 'PASSWORD_RESET')),
    token_hash CHAR(64) NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT fk_auth_action_tokens_user FOREIGN KEY (organization_id, user_id)
        REFERENCES users(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_auth_action_tokens_org_id UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_auth_action_tokens_lookup
    ON auth_action_tokens (organization_id, user_id, token_type);

-- Table 43: Transient OAuth2 PKCE State & One-Time Exchange Codes (Pre-Tenant Callback Store)
CREATE TABLE IF NOT EXISTS oauth_transient_states (
    state_hash CHAR(64) PRIMARY KEY,
    provider VARCHAR(30) NOT NULL DEFAULT 'ATLASSIAN' CHECK (provider IN ('ATLASSIAN')),
    pkce_verifier_ciphertext TEXT NOT NULL,
    nonce_hash CHAR(64) NOT NULL,
    redirect_origin VARCHAR(512) NOT NULL,
    exchange_code_hash CHAR(64) UNIQUE,
    resolved_organization_id UUID REFERENCES organizations(id) ON DELETE CASCADE,
    resolved_user_id UUID,
    resolved_session_id UUID,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_oauth_transient_states_expires
    ON oauth_transient_states (expires_at);

-- ============================================================================
-- 3. LEAST-PRIVILEGE GRANTS & FORCE ROW LEVEL SECURITY
-- ============================================================================

GRANT SELECT, INSERT, UPDATE ON
    user_oauth_accounts,
    user_password_credentials,
    refresh_sessions,
    auth_action_tokens,
    oauth_transient_states
TO audittrail_app;

-- Allow deleting expired transient OAuth states only
GRANT DELETE ON oauth_transient_states TO audittrail_app;

-- Restrict auditor role away from password hashes, session tokens, and reset tokens
REVOKE ALL ON user_password_credentials, refresh_sessions, auth_action_tokens, oauth_transient_states
FROM audittrail_readonly_auditor;
GRANT SELECT ON user_oauth_accounts TO audittrail_readonly_auditor;

DO $$
DECLARE
    tbl text;
    new_tenant_tables text[] := ARRAY[
        'user_oauth_accounts',
        'user_password_credentials',
        'refresh_sessions',
        'auth_action_tokens'
    ];
BEGIN
    FOREACH tbl IN ARRAY new_tenant_tables
    LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);

        EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_policy ON %I;', tbl);
        EXECUTE format('
            CREATE POLICY tenant_isolation_policy ON %I
                FOR ALL
                TO audittrail_app, audittrail_readonly_auditor
                USING (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::UUID)
                WITH CHECK (organization_id = NULLIF(current_setting(''app.current_organization_id'', true), '''')::UUID);
        ', tbl);
    END LOOP;
END $$;

-- ============================================================================
-- 4. NARROWLY SCOPED SECURITY DEFINER PRE-AUTH IDENTITY LOOKUP FUNCTIONS
--    Returns ONLY non-secret routing identifiers so caller enters withTenantTransaction()
-- ============================================================================

CREATE OR REPLACE FUNCTION fn_auth_lookup_user_by_email(p_email TEXT)
RETURNS TABLE (
    organization_id UUID,
    user_id UUID,
    is_active BOOLEAN,
    email_verified_at TIMESTAMPTZ
) AS $$
BEGIN
    RETURN QUERY
    SELECT c.organization_id, c.user_id, u.is_active, u.email_verified_at
    FROM user_password_credentials c
    JOIN users u ON c.organization_id = u.organization_id AND c.user_id = u.id
    JOIN organizations o ON c.organization_id = o.id
    WHERE LOWER(c.email) = LOWER(TRIM(p_email))
      AND o.is_active = TRUE
    LIMIT 1;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION fn_auth_lookup_atlassian_identity(p_cloud_id TEXT, p_account_id TEXT)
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
    FROM organizations o
    LEFT JOIN user_oauth_accounts oa
      ON oa.organization_id = o.id
     AND oa.provider = 'ATLASSIAN'
     AND oa.provider_account_id = p_account_id
    LEFT JOIN users u
      ON u.organization_id = o.id
     AND (u.id = oa.user_id OR u.atlassian_account_id = p_account_id)
    WHERE o.atlassian_cloud_id = p_cloud_id
    ORDER BY (oa.user_id IS NOT NULL) DESC NULLS LAST
    LIMIT 1;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION fn_auth_lookup_action_token(p_token_type TEXT, p_token_hash CHAR(64))
RETURNS TABLE (
    organization_id UUID,
    user_id UUID
) AS $$
BEGIN
    RETURN QUERY
    SELECT t.organization_id, t.user_id
    FROM auth_action_tokens t
    WHERE t.token_type = p_token_type
      AND t.token_hash = p_token_hash
      AND t.consumed_at IS NULL
    LIMIT 1;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

CREATE OR REPLACE FUNCTION fn_auth_lookup_refresh_session(p_token_hash CHAR(64))
RETURNS TABLE (
    organization_id UUID,
    session_id UUID,
    family_id UUID,
    user_id UUID
) AS $$
BEGIN
    RETURN QUERY
    SELECT s.organization_id, s.id AS session_id, s.family_id, s.user_id
    FROM refresh_sessions s
    WHERE s.token_hash = p_token_hash
    LIMIT 1;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp;

REVOKE ALL ON FUNCTION
    fn_auth_lookup_user_by_email(TEXT),
    fn_auth_lookup_atlassian_identity(TEXT, TEXT),
    fn_auth_lookup_action_token(TEXT, CHAR(64)),
    fn_auth_lookup_refresh_session(CHAR(64))
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
    fn_auth_lookup_user_by_email(TEXT),
    fn_auth_lookup_atlassian_identity(TEXT, TEXT),
    fn_auth_lookup_action_token(TEXT, CHAR(64)),
    fn_auth_lookup_refresh_session(CHAR(64))
TO audittrail_app;

COMMIT;

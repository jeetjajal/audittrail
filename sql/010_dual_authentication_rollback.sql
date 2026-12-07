-- ============================================================================
-- AUDITTRAIL AI — ROLLBACK MIGRATION 010: DUAL AUTHENTICATION
-- Reverts 010_dual_authentication.sql cleanly while preserving audit history
-- ============================================================================

BEGIN;

-- 1. Drop pre-auth SECURITY DEFINER lookup functions
DROP FUNCTION IF EXISTS fn_auth_lookup_refresh_session(CHAR(64));
DROP FUNCTION IF EXISTS fn_auth_lookup_action_token(TEXT, CHAR(64));
DROP FUNCTION IF EXISTS fn_auth_lookup_atlassian_identity(TEXT, TEXT);
DROP FUNCTION IF EXISTS fn_auth_lookup_user_by_email(TEXT);

-- 2. Drop authentication tables (reverse dependency order)
DROP TABLE IF EXISTS oauth_transient_states;
DROP TABLE IF EXISTS auth_action_tokens;
DROP TABLE IF EXISTS refresh_sessions;
DROP TABLE IF EXISTS user_password_credentials;
DROP TABLE IF EXISTS user_oauth_accounts;

-- 3. Drop added columns on users
ALTER TABLE users
    DROP COLUMN IF EXISTS last_login_at,
    DROP COLUMN IF EXISTS auth_primary_method,
    DROP COLUMN IF EXISTS email_verified_at;

-- 4. Restore NOT NULL constraints only if no NULL standalone rows remain
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM users WHERE atlassian_account_id IS NULL) THEN
        ALTER TABLE users ALTER COLUMN atlassian_account_id SET NOT NULL;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM organizations
        WHERE atlassian_cloud_id IS NULL OR atlassian_installation_id IS NULL
    ) THEN
        ALTER TABLE organizations
            ALTER COLUMN atlassian_cloud_id SET NOT NULL,
            ALTER COLUMN atlassian_installation_id SET NOT NULL;
    END IF;
END $$;

COMMIT;

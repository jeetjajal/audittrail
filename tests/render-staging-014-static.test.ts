import fs from 'fs';
import path from 'path';

describe('Render Staging Migration 014 Static Security Verification', () => {
  const sqlPath = path.resolve(__dirname, '..', 'sql', 'staging', '014_render_security_hardening.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');

  it('enforces audittrail_staging DB guard, ADMIN OPTION preflight, and no SUPERUSER/BYPASSRLS', () => {
    expect(sql).toContain("pg_catalog.current_database() <> 'audittrail_staging'");
    expect(sql).toContain('m.admin_option = TRUE');
    expect(sql).not.toMatch(/\bCREATE\s+ROLE\b/i);
    expect(sql).not.toMatch(/\bWITH\s+[^\n]*\b(SUPERUSER|BYPASSRLS)\b/i);
  });

  it('grants only minimum required organizations columns and never grants password_hash', () => {
    expect(sql).toMatch(
      /GRANT SELECT \(id, is_active, atlassian_cloud_id\)\s+ON public\.organizations TO audittrail_tenant_lookup_owner;/
    );
    expect(sql).not.toMatch(/GRANT SELECT ON public\.organizations TO audittrail_tenant_lookup_owner/);
    expect(sql).not.toMatch(/GRANT SELECT \([^)]*password_hash[^)]*\)/);
    expect(sql).toContain(
      "pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.user_password_credentials', 'password_hash', 'SELECT')"
    );
    expect(sql).toContain(
      "pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'id', 'SELECT')"
    );
    expect(sql).toContain(
      "pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'is_active', 'SELECT')"
    );
    expect(sql).toContain(
      "pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'atlassian_cloud_id', 'SELECT')"
    );
    expect(sql).toContain(
      "pg_catalog.has_column_privilege('audittrail_tenant_lookup_owner', 'public.organizations', 'name', 'SELECT')"
    );
  });

  it('converts fn_audit_chain_trigger() to SECURITY INVOKER with restricted search_path', () => {
    expect(sql).toMatch(
      /CREATE OR REPLACE FUNCTION public\.fn_audit_chain_trigger\(\)[\s\S]*?\$\$ LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp;/
    );
    expect(sql).toContain(
      'REVOKE ALL ON FUNCTION public.fn_audit_chain_trigger() FROM PUBLIC, audittrail_app, audittrail_readonly_auditor;'
    );
  });

  it('secures all four pre-auth lookup functions with audittrail_tenant_lookup_owner and GUC RLS policies', () => {
    const fns = [
      'fn_auth_lookup_user_by_email(TEXT)',
      'fn_auth_lookup_atlassian_identity(TEXT, TEXT)',
      'fn_auth_lookup_action_token(TEXT, CHAR(64))',
      'fn_auth_lookup_refresh_session(CHAR(64))',
    ];
    for (const fn of fns) {
      expect(sql).toContain(`ALTER FUNCTION public.${fn} OWNER TO audittrail_tenant_lookup_owner;`);
    }
    expect(sql).toMatch(/FROM PUBLIC, audittrail_readonly_auditor;/);
    expect(sql).toMatch(/GRANT EXECUTE ON FUNCTION[\s\S]*?TO audittrail_app;/);

    const policies = [
      'tenant_lookup_owner_org_by_id ON public.organizations',
      'tenant_lookup_owner_org_by_cloud ON public.organizations',
      'tenant_lookup_owner_users_select ON public.users',
      'tenant_lookup_owner_pwd_cred_select ON public.user_password_credentials',
      'tenant_lookup_owner_oauth_select ON public.user_oauth_accounts',
      'tenant_lookup_owner_action_token_select ON public.auth_action_tokens',
      'tenant_lookup_owner_refresh_select ON public.refresh_sessions',
    ];
    for (const pol of policies) {
      expect(sql).toContain(`CREATE POLICY ${pol}`);
    }
  });

  it('includes fail-closed post-migration catalog assertions', () => {
    expect(sql).not.toMatch(/has_function_privilege\('PUBLIC'/);
    expect(sql).toContain('pg_catalog.aclexplode(v_fn.proacl)');
    expect(sql).toContain('a.grantee = 0::oid');
    expect(sql).toContain('GRANT USAGE ON SCHEMA public TO audittrail_tenant_lookup_owner;');
    expect(sql).toContain(
      "pg_catalog.has_schema_privilege('audittrail_tenant_lookup_owner', 'public', 'USAGE')"
    );
    expect(sql).toContain(
      "pg_catalog.has_schema_privilege('audittrail_tenant_lookup_owner', 'public', 'CREATE')"
    );
    expect(sql).toContain("POSTCHECK_FAILED: PUBLIC holds CREATE privilege on schema public");
    expect(sql).toContain("POSTCHECK_FAILED: fn_audit_chain_trigger() must be SECURITY INVOKER");
    expect(sql).toContain("POSTCHECK_FAILED: PUBLIC holds ACL privilege");
    expect(sql).toContain("POSTCHECK_FAILED: audittrail_app holds TRUNCATE/TRIGGER/MAINTAIN");
    expect(sql).toContain("POSTCHECK_FAILED: audittrail_readonly_auditor holds write/DDL privilege");
  });
});

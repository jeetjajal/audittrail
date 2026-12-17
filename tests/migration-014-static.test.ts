import fs from 'fs';
import path from 'path';

describe('Migration 014 Static Security & PostgreSQL 18.6 Compatibility', () => {
  const migrationSql = fs.readFileSync(
    path.resolve(__dirname, '../sql/014_security_hardening.sql'),
    'utf8'
  );
  const rollbackSql = fs.readFileSync(
    path.resolve(__dirname, '../sql/014_security_hardening_rollback.sql'),
    'utf8'
  );

  it('uses built-in pg_catalog.sha256 instead of pg_catalog.digest under restricted search_path', () => {
    expect(migrationSql).not.toMatch(/pg_catalog\.digest\s*\(/i);
    expect(rollbackSql).not.toMatch(/pg_catalog\.digest\s*\(/i);
    expect(migrationSql).toContain("pg_catalog.sha256(pg_catalog.convert_to(v_payload, 'UTF8'))");
    expect(rollbackSql).toContain("pg_catalog.sha256(pg_catalog.convert_to(v_payload, 'UTF8'))");
  });

  it('audits PUBLIC privileges via pg_catalog.aclexplode(c.relacl) and grantee = 0::oid', () => {
    expect(migrationSql).not.toMatch(/has_table_privilege\s*\(\s*'PUBLIC'/i);
    expect(migrationSql).toContain('pg_catalog.aclexplode(c.relacl)');
    expect(migrationSql).toContain('a.grantee = 0::oid');
  });

  it('enforces UTC timezone formatting, active challenge expiry index, search_path, and privilege revocations', () => {
    expect(migrationSql).toContain("AT TIME ZONE 'UTC'");
    expect(migrationSql).toContain('SET search_path = pg_catalog, pg_temp');
    expect(migrationSql).toContain('idx_sig_reauth_active_expiry');
    expect(migrationSql).toContain('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC');
    expect(migrationSql).toContain('REVOKE TRIGGER, MAINTAIN, TRUNCATE ON ALL TABLES IN SCHEMA public');
    expect(migrationSql).toContain('PREFLIGHT_FAILED');
    expect(migrationSql).toContain('POSTCHECK_FAILED');
  });

  it('hardens legacy 001/007/010 functions with schema-qualified references and restricted search_path', () => {
    expect(migrationSql).toContain('ALTER FUNCTION public.fn_set_updated_at() SET search_path = pg_catalog, pg_temp');
    expect(migrationSql).toContain('ALTER FUNCTION public.fn_canonical_json_text(jsonb) SET search_path = pg_catalog, pg_temp');
    expect(migrationSql).toContain('ALTER FUNCTION public.fn_prohibit_audit_mutation() SET search_path = pg_catalog, pg_temp');
    expect(migrationSql).toContain('public.fn_auth_lookup_user_by_email(p_email TEXT)');
    expect(migrationSql).toContain('public.fn_auth_lookup_atlassian_identity(p_cloud_id TEXT, p_account_id TEXT)');
    expect(migrationSql).toContain('public.fn_auth_lookup_action_token(p_token_type TEXT, p_token_hash CHAR(64))');
    expect(migrationSql).toContain('public.fn_auth_lookup_refresh_session(p_token_hash CHAR(64))');
  });
});

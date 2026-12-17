import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

describe('Migration 015 Static Composite FK, Rollback & Safety Verification', () => {
  const migrationSql = fs.readFileSync(
    path.resolve(__dirname, '../sql/015_fk_cleanup.sql'),
    'utf8'
  );
  const rollbackSql = fs.readFileSync(
    path.resolve(__dirname, '../sql/015_fk_cleanup_rollback.sql'),
    'utf8'
  );

  it('defines all five forward composite FKs with exact referenced columns and column-specific ON DELETE SET NULL', () => {
    expect(migrationSql).toContain('ADD CONSTRAINT fk_root_causes_verification_evidence');
    expect(migrationSql).toContain('FOREIGN KEY (organization_id, verification_evidence_id)');
    expect(migrationSql).toContain('REFERENCES public.documents (organization_id, id)');
    expect(migrationSql).toContain('ON DELETE SET NULL (verification_evidence_id)');

    expect(migrationSql).toContain('ADD CONSTRAINT fk_five_whys_doc');
    expect(migrationSql).toContain('FOREIGN KEY (organization_id, evidence_document_id)');
    expect(migrationSql).toContain('ON DELETE SET NULL (evidence_document_id)');

    expect(migrationSql).toContain('ADD CONSTRAINT fk_clusters_device');
    expect(migrationSql).toContain('FOREIGN KEY (organization_id, device_id)');
    expect(migrationSql).toContain('REFERENCES public.medical_devices (organization_id, id)');
    expect(migrationSql).toContain('ON DELETE SET NULL (device_id)');

    expect(migrationSql).toContain('ADD CONSTRAINT fk_clusters_capa');
    expect(migrationSql).toContain('FOREIGN KEY (organization_id, escalated_capa_id)');
    expect(migrationSql).toContain('REFERENCES public.capas (organization_id, id)');
    expect(migrationSql).toContain('ON DELETE SET NULL (escalated_capa_id)');

    expect(migrationSql).toContain('ADD CONSTRAINT fk_reports_document');
    expect(migrationSql).toContain('FOREIGN KEY (organization_id, document_id)');
    expect(migrationSql).toContain('ON DELETE SET NULL (document_id)');
  });

  it('enforces PG 15+ preflight, tenant-scoped orphan check, NOT VALID + VALIDATE CONSTRAINT, and 5-FK postflight', () => {
    expect(migrationSql).toContain('BEGIN;');
    expect(migrationSql).toContain('COMMIT;');
    expect(migrationSql).toContain("current_setting('server_version_num')::INT < 150000");
    expect(migrationSql).toContain('WHERE d.organization_id = rc.organization_id');
    expect(migrationSql).toContain('Orphaned root_causes.verification_evidence_id references detected');
    expect(migrationSql).toContain('NOT VALID');
    expect(migrationSql).toContain('VALIDATE CONSTRAINT fk_root_causes_verification_evidence');
    expect(migrationSql).toContain('v_missing_count <> 5');
    expect(migrationSql).not.toContain('idx_sig_reauth_active_expiry');
  });

  it('rollback drops the new root_causes FK, restores exact pre-015 full-tuple ON DELETE SET NULL definitions, and fails closed', () => {
    expect(rollbackSql).toContain('BEGIN;');
    expect(rollbackSql).toContain('COMMIT;');
    expect(rollbackSql).toContain('PREFLIGHT_FAILED');
    expect(rollbackSql).toContain('v_post015_count <> 5');
    expect(rollbackSql).toContain('DROP CONSTRAINT IF EXISTS fk_root_causes_verification_evidence');

    // Must restore exact pre-015 full-tuple ON DELETE SET NULL (4 occurrences)
    const fullTupleMatches = rollbackSql.match(/ON DELETE SET NULL;/g) ?? [];
    expect(fullTupleMatches).toHaveLength(4);

    // Must NOT preserve column-specific ON DELETE SET NULL (<col>) clauses in rollback
    expect(rollbackSql).not.toMatch(/ON DELETE SET NULL\s*\(/i);

    // Must verify restored pre-015 catalog state (absent root_causes FK + 4 full-tuple FKs)
    expect(rollbackSql).toContain('POSTCHECK_FAILED');
    expect(rollbackSql).toContain('c.confdelsetcols IS NULL');
    expect(rollbackSql).toContain('v_restored_count <> 4');
  });

  it('preserves historical Migration 014 unmodified', () => {
    const m014Bytes = fs.readFileSync(
      path.resolve(__dirname, '../sql/014_security_hardening.sql')
    );
    const sha256 = crypto.createHash('sha256').update(m014Bytes).digest('hex').toUpperCase();
    expect(sha256).toBe('4E4045CB0610957EDD120B72DE73724D250D292C7986BD2B0E3A22C3A07F34EF');
  });
});

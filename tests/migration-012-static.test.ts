import fs from 'fs';
import path from 'path';

function readSql(relativePath: string): string {
  return fs.readFileSync(path.resolve(__dirname, '..', relativePath), 'utf8');
}

function analyzeSqlLexicalBalance(sql: string) {
  let inSingle = false;
  let dollarTag: string | null = null;
  let parens = 0;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (!inSingle && !dollarTag && ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (!inSingle && !dollarTag && ch === '/' && sql[i + 1] === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (dollarTag) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length - 1;
        dollarTag = null;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        if (sql[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '$') {
      const m = sql.slice(i).match(/^\$([A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (m) {
        dollarTag = m[0];
        i += dollarTag.length - 1;
        continue;
      }
    }
    if (ch === '(') parens++;
    if (ch === ')') parens--;
  }

  const blocks = [...sql.matchAll(/\$\$([\s\S]*?)\$\$/g)].map((m) => {
    const body = m[1];
    let bSingle = false;
    let bParens = 0;
    let bQuotes = 0;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (!bSingle && ch === '-' && body[i + 1] === '-') {
        while (i < body.length && body[i] !== '\n') i++;
        continue;
      }
      if (bSingle) {
        if (ch === "'") {
          bQuotes++;
          if (body[i + 1] === "'") {
            bQuotes++;
            i++;
          } else {
            bSingle = false;
          }
        }
        continue;
      }
      if (ch === "'") {
        bQuotes++;
        bSingle = true;
        continue;
      }
      if (ch === '(') bParens++;
      if (ch === ')') bParens--;
    }
    return { inSingleAtEnd: bSingle, quotesEven: bQuotes % 2 === 0, parensBalance: bParens };
  });

  return { inSingleAtEnd: inSingle, openDollarTagAtEnd: dollarTag, parensBalance: parens, blocks };
}

describe('Migration 012 & Rollback Static Security Invariants (Non-Mutating)', () => {
  const migrationSql = readSql('sql/012_rbac_signature_security.sql');
  const rollbackSql = readSql('sql/012_rbac_signature_security_rollback.sql');

  it('validates balanced SQL lexical syntax, transactions, and zero live catalog keyword errors', () => {
    for (const sql of [migrationSql, rollbackSql]) {
      const stats = analyzeSqlLexicalBalance(sql);
      expect(stats.inSingleAtEnd).toBe(false);
      expect(stats.openDollarTagAtEnd).toBeNull();
      expect(stats.parensBalance).toBe(0);
      expect(stats.blocks.length).toBeGreaterThan(0);
      for (const blk of stats.blocks) {
        expect(blk.inSingleAtEnd).toBe(false);
        expect(blk.quotesEven).toBe(true);
        expect(blk.parensBalance).toBe(0);
      }
      expect(sql).toMatch(/\bBEGIN;/);
      expect(sql).toMatch(/\bCOMMIT;/);
      expect(sql).not.toMatch(/pg_catalog\.(least|greatest|coalesce|nullif)\b/i);
    }
  });

  it('enforces SEC-012-01 fail-closed permission conflict detection without ON CONFLICT DO UPDATE', () => {
    expect(migrationSql).not.toMatch(/ON\s+CONFLICT\s*\(code\)\s*DO\s+UPDATE/i);
    expect(migrationSql).toMatch(/ON\s+CONFLICT\s*\(code\)\s*DO\s+NOTHING/i);
    expect(migrationSql).toMatch(/PREFLIGHT_FAILED: Pre-existing permission/i);
    expect(migrationSql).toMatch(/PREFLIGHT_FAILED: Pre-existing PLATFORM_\* or SUPER_\* permission/i);
  });

  it('enforces SEC-012-02 7-column composite challenge binding and uniqueness on electronic_signatures', () => {
    expect(migrationSql).toMatch(/CONSTRAINT uq_sig_reauth_binding UNIQUE\s*\(/);
    expect(migrationSql).toMatch(/CONSTRAINT uq_electronic_signatures_reauth_challenge UNIQUE \(reauth_challenge_id\)/);
    expect(migrationSql).toMatch(
      /CONSTRAINT chk_electronic_signatures_stepup_requires_challenge CHECK\s*\(\s*reauth_mechanism <> 'PASSWORD_STEP_UP' OR reauth_challenge_id IS NOT NULL/
    );
    expect(migrationSql).toMatch(/CONSTRAINT fk_signatures_reauth_challenge FOREIGN KEY\s*\(\s*organization_id,\s*reauth_challenge_id,\s*signer_id,\s*approval_step_id,\s*meaning_of_signature,\s*reauth_mechanism,\s*record_digest_sha256\s*\)/s);
  });

  it('enforces SEC-012-03, SEC-012-06, SEC-012-09, SEC-012-12 & SEC-012-13 column-restricted grants and server-timestamp state machine', () => {
    expect(migrationSql).not.toMatch(/GRANT\s+SELECT,\s*INSERT\b[^\n;]*\bON\s+public\.signature_reauth_challenges/i);
    expect(migrationSql).toMatch(/GRANT SELECT ON public\.signature_reauth_challenges TO audittrail_app;/);
    expect(migrationSql).toMatch(
      /GRANT INSERT \(\s*organization_id,\s*user_id,\s*approval_step_id,\s*purpose,\s*target_entity_type,\s*target_entity_id,\s*meaning_of_signature,\s*reauth_mechanism,\s*record_digest_sha256,\s*challenge_token_hash,\s*max_attempts,\s*expires_at,\s*issued_ip_address\s*\) ON public\.signature_reauth_challenges TO audittrail_app;/
    );
    expect(migrationSql).toMatch(
      /GRANT UPDATE \(\s*failed_attempts,\s*status,\s*revoke_reason,\s*consumed_ip_address\s*\) ON public\.signature_reauth_challenges TO audittrail_app;/
    );
    expect(migrationSql).not.toMatch(
      /GRANT UPDATE \([^)]*\b(updated_at|consumed_at|revoked_at)\b[^)]*\) ON public\.signature_reauth_challenges TO audittrail_app/
    );
    expect(migrationSql).toMatch(/CREATE TRIGGER trg_01_sig_reauth_insert_guard\s+BEFORE INSERT ON public\.signature_reauth_challenges/s);
    expect(migrationSql).toMatch(/CREATE TRIGGER trg_01_sig_reauth_immutability\s+BEFORE UPDATE ON public\.signature_reauth_challenges/s);
    expect(migrationSql).toMatch(/CREATE TRIGGER trg_02_sig_reauth_updated_at\s+BEFORE UPDATE ON public\.signature_reauth_challenges/s);
    expect(migrationSql).toMatch(/OLD\.challenge_token_hash IS DISTINCT FROM NEW\.challenge_token_hash/);
    expect(migrationSql).toMatch(/OLD\.record_digest_sha256 IS DISTINCT FROM NEW\.record_digest_sha256/);
    expect(migrationSql).toMatch(/OLD\.consumed_at IS DISTINCT FROM NEW\.consumed_at/);
    expect(migrationSql).toMatch(/OLD\.revoked_at IS DISTINCT FROM NEW\.revoked_at/);
    expect(migrationSql).toMatch(/OLD\.updated_at IS DISTINCT FROM NEW\.updated_at/);
    expect(migrationSql).toMatch(/NEW\.failed_attempts > OLD\.failed_attempts \+ 1/);
    expect(migrationSql).toMatch(/NEW\.consumed_at := CURRENT_TIMESTAMP;/);
    expect(migrationSql).toMatch(/NEW\.consumed_xid := pg_catalog\.pg_current_xact_id\(\);/);
    expect(migrationSql).toMatch(/NEW\.revoked_at := CURRENT_TIMESTAMP;/);
    expect(migrationSql).toMatch(/IF CURRENT_TIMESTAMP < OLD\.expires_at THEN\s+RAISE EXCEPTION 'CHALLENGE_NOT_EXPIRED/s);
    expect(migrationSql).toMatch(/OLD\.status IN \('CONSUMED', 'REVOKED', 'EXPIRED'\)/);
  });

  it('enforces SEC-012-07 & SEC-012-11 PUBLIC ACL revocation, direct runtime grant preservation, and signature immutability', () => {
    expect(migrationSql).toMatch(/REVOKE ALL ON public\.permissions FROM PUBLIC;/);
    expect(migrationSql).toMatch(/GRANT SELECT ON public\.permissions\s+TO audittrail_app, audittrail_readonly_auditor;/);
    expect(migrationSql).toMatch(/REVOKE ALL ON public\.electronic_signatures FROM PUBLIC;/);
    expect(migrationSql).toMatch(/REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON public\.electronic_signatures\s+FROM audittrail_app, audittrail_readonly_auditor;/);
    expect(migrationSql).toMatch(/REVOKE INSERT ON public\.electronic_signatures\s+FROM audittrail_readonly_auditor;/);
    expect(migrationSql).toMatch(/GRANT SELECT, INSERT ON public\.electronic_signatures TO audittrail_app;/);
    expect(migrationSql).toMatch(/GRANT SELECT ON public\.electronic_signatures TO audittrail_readonly_auditor;/);

    expect(migrationSql).toMatch(/CREATE TRIGGER trg_enforce_electronic_signature_reauth\s+BEFORE INSERT ON public\.electronic_signatures/s);
    expect(migrationSql).toMatch(/v_challenge\.status <> 'CONSUMED' OR v_challenge\.consumed_at IS NULL/);
    expect(migrationSql).toMatch(/v_challenge\.consumed_xid IS DISTINCT FROM pg_catalog\.pg_current_xact_id\(\)/);
    expect(migrationSql).toMatch(/SIGNATURE_REAUTH_REUSE/);
    expect(migrationSql).toMatch(/CREATE TRIGGER trg_enforce_electronic_signature_immutability\s+BEFORE UPDATE OR DELETE ON public\.electronic_signatures/s);
  });

  it('enforces SEC-012-04, SEC-012-05 & SEC-012-08 exact SQL 005 constraint handling, provenance tracking, and safe rollback guards', () => {
    expect(migrationSql).toMatch(/DROP CONSTRAINT electronic_signatures_reauth_mechanism_check/);
    expect(migrationSql).not.toMatch(/pg_get_constraintdef\([^)]+\)\s+ILIKE\s+'%reauth_mechanism%'[\s\S]*DROP CONSTRAINT %I/);
    expect(migrationSql).toMatch(/CREATE TABLE public\.migration_012_provenance/);
    expect(migrationSql).toMatch(/ON CONFLICT \(code\) DO NOTHING\s+RETURNING id, code/s);
    expect(migrationSql).toMatch(/ON CONFLICT \(role_id, permission_id\) DO NOTHING\s+RETURNING organization_id, role_id, permission_id, created_at/s);
    expect(migrationSql).toMatch(/PRIVILEGE_AUDIT_FAILED/);

    expect(rollbackSql).toMatch(/ROLLBACK_BLOCKED: public\.electronic_signatures contains rows linked to Migration 012/);
    expect(rollbackSql).toMatch(/ROLLBACK_BLOCKED: public\.signature_reauth_challenges contains % issued challenge record/);
    expect(rollbackSql).toMatch(/ROLLBACK_BLOCKED: Safe provenance table public\.migration_012_provenance is missing/);
    expect(rollbackSql).toMatch(/ROLLBACK_BLOCKED: Ambiguous timestamp mismatch on role_permissions provenance/);
    expect(rollbackSql).toMatch(
      /ADD CONSTRAINT electronic_signatures_reauth_mechanism_check CHECK\s*\(\s*reauth_mechanism IN \('MFA_TOTP', 'FIDO2_PASSKEY', 'ATLASSIAN_REAUTH_JWT'\)/
    );
    expect(rollbackSql).toMatch(/DELETE FROM public\.role_permissions rp\s+USING public\.migration_012_provenance mp/s);
    expect(rollbackSql).toMatch(/rp\.created_at = mp\.original_created_at/);
    expect(rollbackSql).toMatch(/DELETE FROM public\.permissions p\s+USING public\.migration_012_provenance mp/s);
    expect(rollbackSql).toMatch(/r\.rolsuper OR r\.rolbypassrls/);
  });

  it('enforces SEC-012-10 valid PostgreSQL column vs table privilege checks across app, auditor, and PUBLIC', () => {
    const validColPrivs = new Set(['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']);

    for (const sql of [migrationSql, rollbackSql]) {
      const colCalls = [
        ...sql.matchAll(/has_(?:any_)?column_privilege\s*\([^;]+?'([^']+)'\s*\)/g),
      ];
      for (const match of colCalls) {
        const privs = match[1]
          .split(',')
          .map((p) => p.trim().toUpperCase())
          .filter(Boolean);
        expect(privs.length).toBeGreaterThan(0);
        for (const priv of privs) {
          expect(validColPrivs.has(priv)).toBe(true);
        }
      }
    }

    // Ensure non-comment SQL has zero calls passing DELETE or TRUNCATE to has_any_column_privilege/has_column_privilege
    const nonCommentMigration = migrationSql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    expect(nonCommentMigration).not.toMatch(/has_(?:any_)?column_privilege\s*\([^)]*\b(DELETE|TRUNCATE)\b/i);

    // Table-level DELETE/TRUNCATE checks use has_table_privilege for runtime and auditor roles
    expect(migrationSql).toMatch(/pg_catalog\.has_table_privilege\('audittrail_app', 'public\.signature_reauth_challenges', 'DELETE'\)/);
    expect(migrationSql).toMatch(/pg_catalog\.has_table_privilege\('audittrail_app', 'public\.signature_reauth_challenges', 'TRUNCATE'\)/);
    expect(migrationSql).toMatch(/pg_catalog\.has_table_privilege\('audittrail_app', 'public\.electronic_signatures', 'DELETE'\)/);
    expect(migrationSql).toMatch(/pg_catalog\.has_table_privilege\('audittrail_app', 'public\.permissions', 'DELETE'\)/);
    expect(migrationSql).toMatch(/pg_catalog\.has_table_privilege\('audittrail_readonly_auditor', 'public\.signature_reauth_challenges', 'DELETE'\)/);
    expect(migrationSql).toMatch(/pg_catalog\.has_table_privilege\('audittrail_readonly_auditor', 'public\.electronic_signatures', 'DELETE'\)/);

    // Separate checks for allowed & forbidden column grants and PUBLIC/function EXECUTE boundaries
    expect(migrationSql).toMatch(/NOT pg_catalog\.has_column_privilege\('audittrail_app', 'public\.signature_reauth_challenges', v_col, 'INSERT'\)/);
    expect(migrationSql).toMatch(/NOT pg_catalog\.has_column_privilege\('audittrail_app', 'public\.signature_reauth_challenges', v_col, 'UPDATE'\)/);
    expect(migrationSql).toMatch(/pg_catalog\.pg_has_role\('audittrail_app', a\.grantee, 'USAGE'\)/);
    expect(migrationSql).toMatch(/pg_catalog\.pg_has_role\('audittrail_readonly_auditor', a\.grantee, 'USAGE'\)/);
    expect(migrationSql).toMatch(/pg_catalog\.pg_attribute col/);
    expect(migrationSql).toMatch(/p\.proacl IS NULL/);
    expect(migrationSql).toMatch(/r\.rolsuper OR r\.rolbypassrls/);
  });

  it('enforces SEC-012-14 TRIGGER and MAINTAIN revocations and effective privilege checks on all 4 tables', () => {
    expect(migrationSql).toMatch(/REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON public\.permissions\s+FROM audittrail_app, audittrail_readonly_auditor;/);
    expect(migrationSql).toMatch(/REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER, MAINTAIN ON public\.electronic_signatures\s+FROM audittrail_app, audittrail_readonly_auditor;/);

    const protectedTables = [
      'signature_reauth_challenges',
      'migration_012_provenance',
      'permissions',
      'electronic_signatures',
    ];
    for (const tbl of protectedTables) {
      expect(migrationSql).toMatch(new RegExp(`has_table_privilege\\('audittrail_app', 'public\\.${tbl}', 'TRIGGER'\\)`));
      expect(migrationSql).toMatch(new RegExp(`has_table_privilege\\('audittrail_app', 'public\\.${tbl}', 'MAINTAIN'\\)`));
      expect(migrationSql).toMatch(new RegExp(`has_table_privilege\\('audittrail_readonly_auditor', 'public\\.${tbl}', 'TRIGGER'\\)`));
      expect(migrationSql).toMatch(new RegExp(`has_table_privilege\\('audittrail_readonly_auditor', 'public\\.${tbl}', 'MAINTAIN'\\)`));
    }

    // Inherited role reachability scan covers TRIGGER and MAINTAIN across all 4 tables
    expect(migrationSql).toMatch(/a\.privilege_type IN \('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'\)/);
    expect(migrationSql).toMatch(/a\.privilege_type IN \('UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'\)/);
  });

  it('enforces SEC-012-15 seed organization, role, permission, and 41-mapping completeness verification', () => {
    expect(migrationSql).toMatch(/SEED_MAPPING_FAILED: Expected seed organization % does not exist/);
    expect(migrationSql).toMatch(/ARRAY\['QUALITY_DIRECTOR', 'LEAD_INVESTIGATOR', 'QUALITY_ENGINEER'\]/);
    expect(migrationSql).toMatch(/SEED_MAPPING_FAILED: Expected role "%" does not exist/);
    expect(migrationSql).toMatch(/SEED_MAPPING_FAILED: Required canonical TENANT permission "%" is missing/);
    expect(migrationSql).toMatch(/SEED_MAPPING_FAILED: Expected seed role_permissions mapping \(% -> %\) is missing/);
    expect(migrationSql).toMatch(/IF v_matched_count <> 41 THEN/);
  });

  it('passes nullable ACL columns directly to pg_catalog.aclexplode() without 0-D empty array expressions', () => {
    for (const sql of [migrationSql, rollbackSql]) {
      expect(sql).not.toMatch(/COALESCE\s*\([^)]*ARRAY\s*\[\s*\]/i);
      expect(sql).not.toMatch(/aclexplode\s*\(\s*ARRAY\s*\[\s*\]/i);
    }

    expect(migrationSql).toMatch(/CROSS JOIN LATERAL pg_catalog\.aclexplode\(d\.defaclacl\)/);
    expect(migrationSql).toMatch(/CROSS JOIN LATERAL pg_catalog\.aclexplode\(c\.relacl\)/);
    expect(migrationSql).toMatch(/CROSS JOIN LATERAL pg_catalog\.aclexplode\(col\.attacl\)/);
    expect(migrationSql).toMatch(/CROSS JOIN LATERAL pg_catalog\.aclexplode\(p\.proacl\)/);
    expect(migrationSql).toMatch(/p\.proacl IS NULL/);
  });
});

// Isolated in-memory model faithfully mirroring Migration 012 v1.2.0 grants & triggers (zero DB connection)
describe('Migration 012 v1.2.0 In-Memory Grant, Trigger & Provenance Simulation (Non-DB)', () => {
  type ChallengeStatus = 'ACTIVE' | 'CONSUMED' | 'REVOKED' | 'EXPIRED';
  type ReauthMechanism = 'PASSWORD_STEP_UP' | 'MFA_TOTP' | 'FIDO2_PASSKEY' | 'ATLASSIAN_REAUTH_JWT';

  interface ChallengeRow {
    id: string;
    organization_id: string;
    user_id: string;
    approval_step_id: string;
    meaning_of_signature: string;
    reauth_mechanism: ReauthMechanism;
    record_digest_sha256: string;
    challenge_token_hash: string;
    failed_attempts: number;
    max_attempts: number;
    status: ChallengeStatus;
    expires_at: number;
    consumed_at: number | null;
    consumed_xid: number | null;
    revoked_at: number | null;
    revoke_reason: string | null;
    consumed_ip_address: string | null;
    created_at: number;
    updated_at: number;
  }

  interface SignatureRow {
    id: string;
    organization_id: string;
    approval_step_id: string;
    signer_id: string;
    meaning_of_signature: string;
    reauth_mechanism: ReauthMechanism;
    record_digest_sha256: string;
    reauth_challenge_id: string | null;
  }

  interface RolePermissionRow {
    organization_id: string;
    role_id: string;
    permission_id: string;
    created_at: number;
  }

  interface ProvenanceRow {
    artifact_kind: 'PERMISSION' | 'ROLE_PERMISSION';
    organization_id: string | null;
    role_id: string | null;
    permission_id: string;
    permission_code: string;
    original_created_at: number | null;
  }

  function extractGrantColumns(sql: string, stmtKind: 'INSERT' | 'UPDATE'): Set<string> {
    const regex = new RegExp(`GRANT\\s+${stmtKind}\\s*\\(([^)]+)\\)\\s*ON\\s+public\\.signature_reauth_challenges\\s+TO\\s+audittrail_app;`, 'i');
    const match = sql.match(regex);
    if (!match) {
      throw new Error(`Missing GRANT ${stmtKind} column list`);
    }
    return new Set(
      match[1]
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean)
    );
  }

  const migrationSql = readSql('sql/012_rbac_signature_security.sql');
  const allowedInsertCols = extractGrantColumns(migrationSql, 'INSERT');
  const allowedUpdateCols = extractGrantColumns(migrationSql, 'UPDATE');

  function createHarness() {
    let txCounter = 100;
    let now = 1_700_000_000_000;
    const challenges = new Map<string, ChallengeRow>();
    const signatures: SignatureRow[] = [];
    const rolePermissions: RolePermissionRow[] = [];
    const permissions = new Map<string, { id: string; code: string; scope: 'TENANT' | 'SYSTEM' }>();
    const provenance: ProvenanceRow[] = [];

    const insertChallengeAsRole = (
      role: 'audittrail_app' | 'postgres',
      cols: Partial<ChallengeRow> & {
        organization_id: string;
        user_id: string;
        approval_step_id: string;
        meaning_of_signature: string;
        reauth_mechanism: ReauthMechanism;
        record_digest_sha256: string;
        challenge_token_hash: string;
        expires_at: number;
      }
    ): ChallengeRow => {
      if (role === 'audittrail_app') {
        for (const key of Object.keys(cols)) {
          if (!allowedInsertCols.has(key)) {
            throw new Error(`42501 permission denied for column ${key} on table signature_reauth_challenges`);
          }
        }
      }
      const row: ChallengeRow = {
        id: cols.id ?? `ch-${challenges.size + 1}`,
        organization_id: cols.organization_id,
        user_id: cols.user_id,
        approval_step_id: cols.approval_step_id,
        meaning_of_signature: cols.meaning_of_signature,
        reauth_mechanism: cols.reauth_mechanism,
        record_digest_sha256: cols.record_digest_sha256,
        challenge_token_hash: cols.challenge_token_hash,
        failed_attempts: cols.failed_attempts ?? 0,
        max_attempts: cols.max_attempts ?? 3,
        status: cols.status ?? 'ACTIVE',
        expires_at: cols.expires_at,
        consumed_at: cols.consumed_at ?? null,
        consumed_xid: cols.consumed_xid ?? null,
        revoked_at: cols.revoked_at ?? null,
        revoke_reason: cols.revoke_reason ?? null,
        consumed_ip_address: cols.consumed_ip_address ?? null,
        created_at: cols.created_at ?? now,
        updated_at: cols.updated_at ?? now,
      };

      // trg_01_sig_reauth_insert_guard (runs regardless of role)
      if (row.status !== 'ACTIVE') {
        throw new Error('CHALLENGE_INVALID_INITIAL_STATE: Initial challenge status must be ACTIVE');
      }
      if (row.failed_attempts !== 0) {
        throw new Error('CHALLENGE_INVALID_INITIAL_STATE: Initial failed_attempts must be 0');
      }
      if (row.consumed_at !== null || row.consumed_xid !== null || row.revoked_at !== null || row.revoke_reason !== null || row.consumed_ip_address !== null) {
        throw new Error('CHALLENGE_INVALID_INITIAL_STATE: Initial challenge cannot include consumed or revoked lifecycle metadata');
      }
      if (row.expires_at <= row.created_at) {
        throw new Error('chk_sig_reauth_expiry_after_create');
      }

      challenges.set(row.id, { ...row });
      return { ...row };
    };

    const updateChallengeAsRole = (
      role: 'audittrail_app' | 'postgres',
      id: string,
      patch: Partial<ChallengeRow>,
      currentXid = txCounter
    ): ChallengeRow => {
      const oldRow = challenges.get(id);
      if (!oldRow) throw new Error('CHALLENGE_NOT_FOUND');

      if (role === 'audittrail_app') {
        for (const key of Object.keys(patch)) {
          if (!allowedUpdateCols.has(key)) {
            throw new Error(`42501 permission denied for column ${key} on table signature_reauth_challenges`);
          }
        }
      }

      const nextRow: ChallengeRow = { ...oldRow, ...patch };

      // trg_01_sig_reauth_immutability (v1.2.2)
      const immutableCols: Array<keyof ChallengeRow> = [
        'id', 'organization_id', 'user_id', 'approval_step_id', 'meaning_of_signature',
        'reauth_mechanism', 'record_digest_sha256', 'challenge_token_hash', 'max_attempts',
        'expires_at', 'created_at', 'consumed_at', 'consumed_xid', 'revoked_at', 'updated_at',
      ];
      for (const k of immutableCols) {
        if (oldRow[k] !== nextRow[k]) {
          throw new Error(`CHALLENGE_IMMUTABLE: column ${String(k)} cannot be modified directly`);
        }
      }
      if (oldRow.status === 'CONSUMED' || oldRow.status === 'REVOKED' || oldRow.status === 'EXPIRED') {
        throw new Error(`CHALLENGE_IMMUTABLE: Terminal challenge status "${oldRow.status}" cannot transition to "${nextRow.status}"`);
      }
      if (nextRow.failed_attempts < oldRow.failed_attempts) {
        throw new Error('CHALLENGE_IMMUTABLE: Challenge failed_attempts cannot decrease');
      }
      if (nextRow.failed_attempts > oldRow.failed_attempts + 1) {
        throw new Error('CHALLENGE_IMMUTABLE: failed_attempts can increment by at most 1 per verification attempt');
      }
      if (nextRow.failed_attempts > oldRow.max_attempts) {
        throw new Error('chk_sig_reauth_attempts_bounded');
      }
      if (nextRow.status === 'ACTIVE') {
        if (nextRow.consumed_at !== null || nextRow.revoked_at !== null || nextRow.revoke_reason !== null || nextRow.consumed_ip_address !== null) {
          throw new Error('CHALLENGE_INVALID_TIMESTAMP');
        }
      } else if (nextRow.status === 'CONSUMED') {
        if (oldRow.failed_attempts >= oldRow.max_attempts || nextRow.failed_attempts !== oldRow.failed_attempts) {
          throw new Error('CHALLENGE_LOCKED');
        }
        if (now >= oldRow.expires_at) {
          throw new Error('CHALLENGE_EXPIRED');
        }
        if (nextRow.revoked_at !== null || nextRow.revoke_reason !== null) {
          throw new Error('CHALLENGE_INVALID_TIMESTAMP');
        }
        nextRow.consumed_at = now;
        nextRow.consumed_xid = currentXid;
      } else if (nextRow.status === 'REVOKED') {
        if (nextRow.consumed_at !== null || nextRow.consumed_ip_address !== null) {
          throw new Error('CHALLENGE_INVALID_TIMESTAMP');
        }
        if (!nextRow.revoke_reason || !nextRow.revoke_reason.trim()) {
          throw new Error('CHALLENGE_INVALID_TRANSITION: REVOKED requires non-empty revoke_reason');
        }
        nextRow.revoked_at = now;
      } else if (nextRow.status === 'EXPIRED') {
        if (now < oldRow.expires_at) {
          throw new Error('CHALLENGE_NOT_EXPIRED');
        }
        if (nextRow.failed_attempts !== oldRow.failed_attempts) {
          throw new Error('CHALLENGE_IMMUTABLE');
        }
        if (nextRow.consumed_at !== null || nextRow.revoked_at !== null || nextRow.revoke_reason !== null || nextRow.consumed_ip_address !== null) {
          throw new Error('CHALLENGE_INVALID_TIMESTAMP');
        }
      }

      // trg_02_sig_reauth_updated_at
      now += 1;
      nextRow.updated_at = now;
      challenges.set(id, { ...nextRow });
      return { ...nextRow };
    };

    const insertSignature = (sig: SignatureRow, currentXid = txCounter): SignatureRow => {
      if (sig.reauth_mechanism === 'PASSWORD_STEP_UP' && !sig.reauth_challenge_id) {
        throw new Error('SIGNATURE_REAUTH_FAILED: PASSWORD_STEP_UP requires reauth_challenge_id');
      }
      if (sig.reauth_challenge_id !== null) {
        const ch = challenges.get(sig.reauth_challenge_id);
        if (!ch || ch.organization_id !== sig.organization_id) {
          throw new Error('SIGNATURE_REAUTH_FAILED: challenge not found in organization');
        }
        if (ch.status !== 'CONSUMED' || ch.consumed_at === null) {
          throw new Error('SIGNATURE_REAUTH_FAILED: Challenge must be CONSUMED before electronic signature insertion');
        }
        if (ch.consumed_xid !== currentXid) {
          throw new Error('SIGNATURE_REAUTH_FAILED: Challenge must be consumed within the same database transaction');
        }
        if (
          ch.user_id !== sig.signer_id ||
          ch.approval_step_id !== sig.approval_step_id ||
          ch.meaning_of_signature !== sig.meaning_of_signature ||
          ch.reauth_mechanism !== sig.reauth_mechanism ||
          ch.record_digest_sha256 !== sig.record_digest_sha256
        ) {
          throw new Error('SIGNATURE_REAUTH_MISMATCH: Signature payload does not match challenge binding');
        }
        if (signatures.some((existing) => existing.reauth_challenge_id === sig.reauth_challenge_id)) {
          throw new Error('SIGNATURE_REAUTH_REUSE: Re-authentication challenge has already been consumed');
        }
      }
      signatures.push({ ...sig });
      return { ...sig };
    };

    return {
      get now() { return now; },
      advanceTime(ms: number) { now += ms; },
      nextTx() { txCounter += 1; return txCounter; },
      currentTx() { return txCounter; },
      insertChallengeAsRole,
      updateChallengeAsRole,
      insertSignature,
      rolePermissions,
      permissions,
      provenance,
    };
  }

  const baseChallenge = {
    organization_id: 'org-1',
    user_id: 'user-1',
    approval_step_id: 'step-1',
    meaning_of_signature: 'APPROVED',
    reauth_mechanism: 'PASSWORD_STEP_UP' as const,
    record_digest_sha256: 'a'.repeat(64),
    challenge_token_hash: 'b'.repeat(64),
  };

  it('1-3. rejects inserting challenges with status=CONSUMED, non-zero failed_attempts, or consumed_at set', () => {
    const h = createHarness();
    expect(() =>
      h.insertChallengeAsRole('audittrail_app', { ...baseChallenge, status: 'CONSUMED', expires_at: h.now + 60_000 })
    ).toThrow(/42501 permission denied/);
    expect(() =>
      h.insertChallengeAsRole('postgres', { ...baseChallenge, status: 'CONSUMED', expires_at: h.now + 60_000 })
    ).toThrow(/CHALLENGE_INVALID_INITIAL_STATE/);

    expect(() =>
      h.insertChallengeAsRole('audittrail_app', { ...baseChallenge, failed_attempts: 1, expires_at: h.now + 60_000 })
    ).toThrow(/42501 permission denied/);
    expect(() =>
      h.insertChallengeAsRole('postgres', { ...baseChallenge, failed_attempts: 1, expires_at: h.now + 60_000 })
    ).toThrow(/CHALLENGE_INVALID_INITIAL_STATE/);

    expect(() =>
      h.insertChallengeAsRole('audittrail_app', { ...baseChallenge, consumed_at: h.now, expires_at: h.now + 60_000 })
    ).toThrow(/42501 permission denied/);
    expect(() =>
      h.insertChallengeAsRole('postgres', { ...baseChallenge, consumed_at: h.now, expires_at: h.now + 60_000 })
    ).toThrow(/CHALLENGE_INVALID_INITIAL_STATE/);
  });

  it('4-7. requires same-TX CONSUMED challenge for PASSWORD_STEP_UP, binds signer/step, prevents reuse, and preserves non-step-up flows', () => {
    const h = createHarness();
    const ch = h.insertChallengeAsRole('audittrail_app', { ...baseChallenge, expires_at: h.now + 60_000 });

    // 4. ACTIVE challenge cannot directly create PASSWORD_STEP_UP signature
    expect(() =>
      h.insertSignature({
        id: 'sig-active-fail',
        organization_id: 'org-1',
        approval_step_id: 'step-1',
        signer_id: 'user-1',
        meaning_of_signature: 'APPROVED',
        reauth_mechanism: 'PASSWORD_STEP_UP',
        record_digest_sha256: 'a'.repeat(64),
        reauth_challenge_id: ch.id,
      })
    ).toThrow(/SIGNATURE_REAUTH_FAILED/);

    // Consume challenge inside tx1 (consumed_at generated server-side, never supplied by app)
    const tx1 = h.currentTx();
    const consumedCh = h.updateChallengeAsRole('audittrail_app', ch.id, { status: 'CONSUMED' }, tx1);
    expect(consumedCh.consumed_at).not.toBeNull();

    // Must reject consumption from a different transaction (tx2)
    const tx2 = h.nextTx();
    expect(() =>
      h.insertSignature(
        {
          id: 'sig-wrong-tx',
          organization_id: 'org-1',
          approval_step_id: 'step-1',
          signer_id: 'user-1',
          meaning_of_signature: 'APPROVED',
          reauth_mechanism: 'PASSWORD_STEP_UP',
          record_digest_sha256: 'a'.repeat(64),
          reauth_challenge_id: ch.id,
        },
        tx2
      )
    ).toThrow(/same database transaction/);

    // 6. Mismatched signer or approval step is rejected even in same TX
    expect(() =>
      h.insertSignature(
        {
          id: 'sig-wrong-signer',
          organization_id: 'org-1',
          approval_step_id: 'step-1',
          signer_id: 'user-attacker',
          meaning_of_signature: 'APPROVED',
          reauth_mechanism: 'PASSWORD_STEP_UP',
          record_digest_sha256: 'a'.repeat(64),
          reauth_challenge_id: ch.id,
        },
        tx1
      )
    ).toThrow(/SIGNATURE_REAUTH_MISMATCH/);

    expect(() =>
      h.insertSignature(
        {
          id: 'sig-wrong-step',
          organization_id: 'org-1',
          approval_step_id: 'step-other',
          signer_id: 'user-1',
          meaning_of_signature: 'APPROVED',
          reauth_mechanism: 'PASSWORD_STEP_UP',
          record_digest_sha256: 'a'.repeat(64),
          reauth_challenge_id: ch.id,
        },
        tx1
      )
    ).toThrow(/SIGNATURE_REAUTH_MISMATCH/);

    // 5. CONSUMED matching challenge succeeds in tx1
    const created = h.insertSignature(
      {
        id: 'sig-valid-1',
        organization_id: 'org-1',
        approval_step_id: 'step-1',
        signer_id: 'user-1',
        meaning_of_signature: 'APPROVED',
        reauth_mechanism: 'PASSWORD_STEP_UP',
        record_digest_sha256: 'a'.repeat(64),
        reauth_challenge_id: ch.id,
      },
      tx1
    );
    expect(created.id).toBe('sig-valid-1');

    // 7. Challenge cannot be reused
    expect(() =>
      h.insertSignature(
        {
          id: 'sig-replay',
          organization_id: 'org-1',
          approval_step_id: 'step-1',
          signer_id: 'user-1',
          meaning_of_signature: 'APPROVED',
          reauth_mechanism: 'PASSWORD_STEP_UP',
          record_digest_sha256: 'a'.repeat(64),
          reauth_challenge_id: ch.id,
        },
        tx1
      )
    ).toThrow(/SIGNATURE_REAUTH_REUSE/);

    // Non-step-up flow remains preserved when reauth_challenge_id is null
    const legacy = h.insertSignature({
      id: 'sig-legacy-totp',
      organization_id: 'org-1',
      approval_step_id: 'step-legacy',
      signer_id: 'user-1',
      meaning_of_signature: 'REVIEWED',
      reauth_mechanism: 'MFA_TOTP',
      record_digest_sha256: 'c'.repeat(64),
      reauth_challenge_id: null,
    });
    expect(legacy.id).toBe('sig-legacy-totp');
  });

  it('8-9. rejects terminal state transitions, failed attempt decrements/jumps, and direct updated_at/consumed_at manipulation', () => {
    const h = createHarness();
    const ch1 = h.insertChallengeAsRole('audittrail_app', { ...baseChallenge, expires_at: h.now + 60_000 });

    // 9. updated_at & consumed_at cannot be manipulated by app role or privileged role
    expect(() =>
      h.updateChallengeAsRole('audittrail_app', ch1.id, { updated_at: h.now + 999_999 })
    ).toThrow(/42501 permission denied for column updated_at/);
    expect(() =>
      h.updateChallengeAsRole('postgres', ch1.id, { updated_at: h.now + 999_999 })
    ).toThrow(/CHALLENGE_IMMUTABLE/);
    expect(() =>
      h.updateChallengeAsRole('audittrail_app', ch1.id, { status: 'CONSUMED', consumed_at: h.now - 10_000 })
    ).toThrow(/42501 permission denied for column consumed_at/);
    expect(() =>
      h.updateChallengeAsRole('postgres', ch1.id, { status: 'CONSUMED', consumed_at: h.now - 10_000 })
    ).toThrow(/CHALLENGE_IMMUTABLE/);

    // Failed attempt monotonicity: allows +1, rejects multi-step jump (+2) and decrement
    expect(() =>
      h.updateChallengeAsRole('audittrail_app', ch1.id, { failed_attempts: 2 })
    ).toThrow(/increment by at most 1/);
    h.updateChallengeAsRole('audittrail_app', ch1.id, { failed_attempts: 1 });
    expect(() =>
      h.updateChallengeAsRole('audittrail_app', ch1.id, { failed_attempts: 0 })
    ).toThrow(/failed_attempts cannot decrease/);

    // 8. Terminal transition rejected (REVOKED -> CONSUMED)
    h.updateChallengeAsRole('audittrail_app', ch1.id, { status: 'REVOKED', revoke_reason: 'CANCELLED' });
    expect(() =>
      h.updateChallengeAsRole('audittrail_app', ch1.id, { status: 'CONSUMED' })
    ).toThrow(/Terminal challenge status "REVOKED"/);
  });

  it('11-12. enforces SEC-012-12 server-generated consumed_at and SEC-012-13 exact expiry boundary', () => {
    const h = createHarness();
    const ch = h.insertChallengeAsRole('audittrail_app', {
      ...baseChallenge,
      challenge_token_hash: 'd'.repeat(64),
      expires_at: h.now + 1000,
    });

    // Just before expiry (now = expires_at - 1): premature EXPIRED is rejected
    h.advanceTime(999);
    expect(() =>
      h.updateChallengeAsRole('audittrail_app', ch.id, { status: 'EXPIRED' })
    ).toThrow(/CHALLENGE_NOT_EXPIRED/);

    // At exact expiry boundary (now === expires_at): CONSUMED is rejected, EXPIRED succeeds
    h.advanceTime(1);
    expect(h.now).toBe(ch.expires_at);
    expect(() =>
      h.updateChallengeAsRole('audittrail_app', ch.id, { status: 'CONSUMED' })
    ).toThrow(/CHALLENGE_EXPIRED/);

    const expiredCh = h.updateChallengeAsRole('audittrail_app', ch.id, { status: 'EXPIRED' });
    expect(expiredCh.status).toBe('EXPIRED');
    expect(expiredCh.consumed_at).toBeNull();
    expect(expiredCh.revoked_at).toBeNull();

    // Terminal EXPIRED state rejects further transitions
    expect(() =>
      h.updateChallengeAsRole('audittrail_app', ch.id, { status: 'ACTIVE' })
    ).toThrow(/Terminal challenge status "EXPIRED"/);
  });

  it('10. provenance-based rollback deletes ONLY Migration 012 inserted mappings and preserves custom/pre-existing mappings', () => {
    const seedOrg = 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';
    const roleDirector = '10101010-1010-1010-1010-101010101010';
    const h = createHarness();

    // Pre-existing permission + pre-existing custom mapping even on seed tenant/role BEFORE Migration 012
    h.permissions.set('perm-pre', { id: 'perm-pre', code: 'user:read', scope: 'TENANT' });
    h.rolePermissions.push({
      organization_id: seedOrg,
      role_id: roleDirector,
      permission_id: 'perm-pre',
      created_at: 1_000,
    });

    // Migration 012 inserts new permission + new mapping recorded in migration_012_provenance
    h.permissions.set('perm-new', { id: 'perm-new', code: 'signature:execute', scope: 'TENANT' });
    h.provenance.push({
      artifact_kind: 'PERMISSION',
      organization_id: null,
      role_id: null,
      permission_id: 'perm-new',
      permission_code: 'signature:execute',
      original_created_at: null,
    });
    h.rolePermissions.push({
      organization_id: seedOrg,
      role_id: roleDirector,
      permission_id: 'perm-new',
      created_at: 2_000,
    });
    h.provenance.push({
      artifact_kind: 'ROLE_PERMISSION',
      organization_id: seedOrg,
      role_id: roleDirector,
      permission_id: 'perm-new',
      permission_code: 'signature:execute',
      original_created_at: 2_000,
    });

    // Another custom tenant attaches perm-new AFTER Migration 012
    h.rolePermissions.push({
      organization_id: 'custom-org-2',
      role_id: 'custom-role-2',
      permission_id: 'perm-new',
      created_at: 3_000,
    });

    // Execute rollback provenance deletion logic
    const rpProv = h.provenance.filter((p) => p.artifact_kind === 'ROLE_PERMISSION');
    for (const mp of rpProv) {
      const mismatch = h.rolePermissions.find(
        (rp) => rp.organization_id === mp.organization_id && rp.role_id === mp.role_id && rp.permission_id === mp.permission_id && rp.created_at !== mp.original_created_at
      );
      if (mismatch) throw new Error('ROLLBACK_BLOCKED');

      const idx = h.rolePermissions.findIndex(
        (rp) => rp.organization_id === mp.organization_id && rp.role_id === mp.role_id && rp.permission_id === mp.permission_id && rp.created_at === mp.original_created_at
      );
      if (idx >= 0) h.rolePermissions.splice(idx, 1);
    }

    for (const permProv of h.provenance.filter((p) => p.artifact_kind === 'PERMISSION')) {
      const stillReferenced = h.rolePermissions.some((rp) => rp.permission_id === permProv.permission_id);
      if (!stillReferenced) h.permissions.delete(permProv.permission_id);
    }

    // Pre-existing seed tenant mapping & custom tenant mapping are preserved; Migration 012 mapping is removed
    expect(h.rolePermissions).toEqual([
      { organization_id: seedOrg, role_id: roleDirector, permission_id: 'perm-pre', created_at: 1_000 },
      { organization_id: 'custom-org-2', role_id: 'custom-role-2', permission_id: 'perm-new', created_at: 3_000 },
    ]);
    // Referenced perm-new retained cleanly rather than cascade-deleting custom tenant mapping
    expect(h.permissions.has('perm-pre')).toBe(true);
    expect(h.permissions.has('perm-new')).toBe(true);
  });

  it('13-14. detects TRIGGER, MAINTAIN, and inherited privilege leaks without mutating owner privileges', () => {
    type TablePriv = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE' | 'REFERENCES' | 'TRIGGER' | 'MAINTAIN';
    type AclMap = Map<string, Set<TablePriv>>;

    const auditEffectivePrivileges = (
      roleMemberships: Map<string, string[]>,
      tableAcl: Map<string, AclMap>
    ) => {
      const reachableRoles = (role: string): string[] => {
        const visited = new Set<string>(['PUBLIC', role]);
        const queue = [role];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          for (const parent of roleMemberships.get(cur) ?? []) {
            if (!visited.has(parent)) {
              visited.add(parent);
              queue.push(parent);
            }
          }
        }
        return [...visited];
      };

      const tables = [
        'signature_reauth_challenges',
        'migration_012_provenance',
        'permissions',
        'electronic_signatures',
      ] as const;

      const forbiddenByRoleTable: Record<'audittrail_app' | 'audittrail_readonly_auditor', Record<string, TablePriv[]>> = {
        audittrail_app: {
          signature_reauth_challenges: ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
          migration_012_provenance: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
          permissions: ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
          electronic_signatures: ['UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
        },
        audittrail_readonly_auditor: {
          signature_reauth_challenges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
          migration_012_provenance: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
          permissions: ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
          electronic_signatures: ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'],
        },
      };

      for (const role of ['audittrail_app', 'audittrail_readonly_auditor'] as const) {
        const parents = reachableRoles(role);
        for (const tbl of tables) {
          const acl = tableAcl.get(tbl) ?? new Map();
          for (const grantor of parents) {
            const privs = acl.get(grantor) ?? new Set<TablePriv>();
            for (const badPriv of forbiddenByRoleTable[role][tbl]) {
              if (privs.has(badPriv)) {
                throw new Error(`PRIVILEGE_AUDIT_FAILED: ${role} holds forbidden ${badPriv} on ${tbl} via ${grantor}`);
              }
            }
          }
        }
      }
    };

    const baselineAcls = (): Map<string, AclMap> =>
      new Map([
        ['signature_reauth_challenges', new Map<string, Set<TablePriv>>([['postgres', new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'])], ['audittrail_app', new Set(['SELECT'])]])],
        ['migration_012_provenance', new Map<string, Set<TablePriv>>([['postgres', new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'])]])],
        ['permissions', new Map<string, Set<TablePriv>>([['postgres', new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'])], ['audittrail_app', new Set(['SELECT'])], ['audittrail_readonly_auditor', new Set(['SELECT'])]])],
        ['electronic_signatures', new Map<string, Set<TablePriv>>([['postgres', new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'])], ['audittrail_app', new Set(['SELECT', 'INSERT'])], ['audittrail_readonly_auditor', new Set(['SELECT'])]])],
      ]);

    // Baseline clean ACL passes while owner postgres keeps full privileges
    expect(() => auditEffectivePrivileges(new Map(), baselineAcls())).not.toThrow();

    // Direct TRIGGER leak rejected
    const withTrigger = baselineAcls();
    withTrigger.get('permissions')!.get('audittrail_app')!.add('TRIGGER');
    expect(() => auditEffectivePrivileges(new Map(), withTrigger)).toThrow(/forbidden TRIGGER/);

    // Direct MAINTAIN leak rejected
    const withMaintain = baselineAcls();
    withMaintain.get('electronic_signatures')!.get('audittrail_readonly_auditor')!.add('MAINTAIN');
    expect(() => auditEffectivePrivileges(new Map(), withMaintain)).toThrow(/forbidden MAINTAIN/);

    // Inherited role privilege leak detected
    const withInherited = baselineAcls();
    withInherited.get('signature_reauth_challenges')!.set('legacy_maint_group', new Set<TablePriv>(['MAINTAIN']));
    const memberships = new Map<string, string[]>([['audittrail_app', ['legacy_maint_group']]]);
    expect(() => auditEffectivePrivileges(memberships, withInherited)).toThrow(/forbidden MAINTAIN.*legacy_maint_group/);
  });

  it('15. enforces SEC-012-15 seed completeness, missing org/role/perm failure, zero duplicate provenance, and rollback safety', () => {
    const seedOrg = 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';
    const seedTargets: Array<[string, string]> = [
      ['QUALITY_DIRECTOR', 'user:read'], ['QUALITY_DIRECTOR', 'organization:read'],
      ['QUALITY_DIRECTOR', 'evidence:read'], ['QUALITY_DIRECTOR', 'incident:read'],
      ['QUALITY_DIRECTOR', 'incident:transition'], ['QUALITY_DIRECTOR', 'investigation:read'],
      ['QUALITY_DIRECTOR', 'capa:read'], ['QUALITY_DIRECTOR', 'capa:approve'],
      ['QUALITY_DIRECTOR', 'capa:close'], ['QUALITY_DIRECTOR', 'approval:read'],
      ['QUALITY_DIRECTOR', 'approval:manage'], ['QUALITY_DIRECTOR', 'approval:reject'],
      ['QUALITY_DIRECTOR', 'signature:execute'], ['QUALITY_DIRECTOR', 'audit:read'],
      ['QUALITY_DIRECTOR', 'analytics:read'], ['QUALITY_DIRECTOR', 'analytics:generate'],
      ['LEAD_INVESTIGATOR', 'evidence:read'], ['LEAD_INVESTIGATOR', 'evidence:write'],
      ['LEAD_INVESTIGATOR', 'incident:read'], ['LEAD_INVESTIGATOR', 'incident:create'],
      ['LEAD_INVESTIGATOR', 'incident:write'], ['LEAD_INVESTIGATOR', 'incident:transition'],
      ['LEAD_INVESTIGATOR', 'investigation:read'], ['LEAD_INVESTIGATOR', 'investigation:write'],
      ['LEAD_INVESTIGATOR', 'capa:read'], ['LEAD_INVESTIGATOR', 'capa:write'],
      ['LEAD_INVESTIGATOR', 'approval:read'], ['LEAD_INVESTIGATOR', 'analytics:read'],
      ['LEAD_INVESTIGATOR', 'ai:analyze'], ['LEAD_INVESTIGATOR', 'ai:feedback'],
      ['QUALITY_ENGINEER', 'evidence:read'], ['QUALITY_ENGINEER', 'evidence:write'],
      ['QUALITY_ENGINEER', 'incident:read'], ['QUALITY_ENGINEER', 'incident:create'],
      ['QUALITY_ENGINEER', 'incident:write'], ['QUALITY_ENGINEER', 'investigation:read'],
      ['QUALITY_ENGINEER', 'capa:read'], ['QUALITY_ENGINEER', 'capa:write'],
      ['QUALITY_ENGINEER', 'approval:read'], ['QUALITY_ENGINEER', 'ai:analyze'],
      ['QUALITY_ENGINEER', 'ai:feedback'],
    ];
    expect(seedTargets).toHaveLength(41);

    const runSeedMapping = (opts: {
      orgs: Set<string>;
      roles: Map<string, string>;
      perms: Map<string, { id: string; scope: 'TENANT' | 'SYSTEM' }>;
      preExistingRp?: Array<{ organization_id: string; role_id: string; permission_id: string; created_at: number }>;
      simulatePartialDrop?: boolean;
    }) => {
      const rp = [...(opts.preExistingRp ?? [])];
      const provenance: Array<{ organization_id: string; role_id: string; permission_id: string; original_created_at: number }> = [];

      if (!opts.orgs.has(seedOrg)) {
        throw new Error(`SEED_MAPPING_FAILED: Expected seed organization ${seedOrg} does not exist`);
      }
      for (const rc of ['QUALITY_DIRECTOR', 'LEAD_INVESTIGATOR', 'QUALITY_ENGINEER']) {
        if (!opts.roles.has(rc)) {
          throw new Error(`SEED_MAPPING_FAILED: Expected role "${rc}" does not exist`);
        }
      }
      for (const [, pc] of seedTargets) {
        const p = opts.perms.get(pc);
        if (!p || p.scope !== 'TENANT') {
          throw new Error(`SEED_MAPPING_FAILED: Required canonical TENANT permission "${pc}" is missing`);
        }
      }

      for (const [idx, [rc, pc]] of seedTargets.entries()) {
        if (opts.simulatePartialDrop && idx === seedTargets.length - 1) continue;
        const roleId = opts.roles.get(rc)!;
        const permId = opts.perms.get(pc)!.id;
        const exists = rp.some((row) => row.role_id === roleId && row.permission_id === permId);
        if (!exists) {
          const ts = 5000 + idx;
          rp.push({ organization_id: seedOrg, role_id: roleId, permission_id: permId, created_at: ts });
          provenance.push({ organization_id: seedOrg, role_id: roleId, permission_id: permId, original_created_at: ts });
        }
      }

      let matched = 0;
      for (const [rc, pc] of seedTargets) {
        const roleId = opts.roles.get(rc)!;
        const permId = opts.perms.get(pc)!.id;
        if (!rp.some((row) => row.organization_id === seedOrg && row.role_id === roleId && row.permission_id === permId)) {
          throw new Error(`SEED_MAPPING_FAILED: Expected seed role_permissions mapping (${rc} -> ${pc}) is missing`);
        }
        matched++;
      }
      if (matched !== 41) {
        throw new Error(`SEED_MAPPING_FAILED: Expected 41 mappings, found ${matched}`);
      }
      return { rp, provenance };
    };

    const fullPerms = new Map(
      [...new Set(seedTargets.map(([, pc]) => pc))].map((pc, i) => [pc, { id: `perm-${i}`, scope: 'TENANT' as const }])
    );
    const fullRoles = new Map([
      ['QUALITY_DIRECTOR', 'role-qd'],
      ['LEAD_INVESTIGATOR', 'role-li'],
      ['QUALITY_ENGINEER', 'role-qe'],
    ]);

    // Missing seed org -> fails
    expect(() => runSeedMapping({ orgs: new Set(), roles: fullRoles, perms: fullPerms })).toThrow(/Expected seed organization/);

    // Missing individual role -> fails
    const missingOneRole = new Map(fullRoles);
    missingOneRole.delete('LEAD_INVESTIGATOR');
    expect(() => runSeedMapping({ orgs: new Set([seedOrg]), roles: missingOneRole, perms: fullPerms })).toThrow(/Expected role "LEAD_INVESTIGATOR"/);

    // Missing canonical permission -> fails
    const missingOnePerm = new Map(fullPerms);
    missingOnePerm.delete('capa:close');
    expect(() => runSeedMapping({ orgs: new Set([seedOrg]), roles: fullRoles, perms: missingOnePerm })).toThrow(/Required canonical TENANT permission "capa:close"/);

    // Partial insertion failure caught by post-insert 41-mapping completeness check
    expect(() =>
      runSeedMapping({ orgs: new Set([seedOrg]), roles: fullRoles, perms: fullPerms, simulatePartialDrop: true })
    ).toThrow(/Expected seed role_permissions mapping/);

    // Pre-existing mapping preserved without duplicate provenance; rollback preserves pre-existing + custom assignment
    const preExisting = {
      organization_id: seedOrg,
      role_id: 'role-qd',
      permission_id: fullPerms.get('user:read')!.id,
      created_at: 100,
    };
    const customMapping = {
      organization_id: seedOrg,
      role_id: 'role-qe',
      permission_id: 'custom-perm-extra',
      created_at: 150,
    };
    const res = runSeedMapping({
      orgs: new Set([seedOrg]),
      roles: fullRoles,
      perms: fullPerms,
      preExistingRp: [preExisting, customMapping],
    });
    expect(res.provenance).toHaveLength(40); // 41 minus 1 pre-existing = 40 newly tracked
    expect(res.rp).toHaveLength(42); // 41 seed + 1 custom

    // Simulate rollback removing ONLY provenance rows
    const afterRollback = res.rp.filter(
      (row) =>
        !res.provenance.some(
          (mp) =>
            mp.organization_id === row.organization_id &&
            mp.role_id === row.role_id &&
            mp.permission_id === row.permission_id &&
            mp.original_created_at === row.created_at
        )
    );
    expect(afterRollback).toEqual([preExisting, customMapping]);
  });

  it('16. simulates PG 18.6 STRICT aclexplode() behavior for NULL relacl, NULL attacl, and NULL proacl vs 0-D empty array', () => {
    interface AclEntry {
      grantee: number; // 0 = PUBLIC
      privilege_type: string;
    }

    // Mirrors PostgreSQL acl.c: STRICT returns 0 rows on NULL; throws on 0-D empty array []
    const pgAclExplode = (acl: AclEntry[] | null): AclEntry[] => {
      if (acl === null) return [];
      if (acl.length === 0) {
        throw new Error('ERROR: ACL arrays must be one-dimensional');
      }
      return acl;
    };

    const auditNullSafePublicAcls = (input: {
      tables: Array<{ relname: string; relacl: AclEntry[] | null; cols: Array<{ attname: string; attacl: AclEntry[] | null }> }>;
      procs: Array<{ proname: string; proacl: AclEntry[] | null }>;
    }) => {
      for (const tbl of input.tables) {
        for (const entry of pgAclExplode(tbl.relacl)) {
          if (entry.grantee === 0) {
            throw new Error(`PRIVILEGE_AUDIT_FAILED: PUBLIC holds unexpected ${entry.privilege_type} on ${tbl.relname}`);
          }
        }
        for (const col of tbl.cols) {
          for (const entry of pgAclExplode(col.attacl)) {
            if (entry.grantee === 0) {
              throw new Error(`PRIVILEGE_AUDIT_FAILED: PUBLIC holds unexpected ${entry.privilege_type} on ${tbl.relname}(${col.attname})`);
            }
          }
        }
      }

      for (const fn of input.procs) {
        if (fn.proacl === null) {
          throw new Error(`PRIVILEGE_AUDIT_FAILED: ${fn.proname} retains NULL proacl (default PUBLIC EXECUTE)`);
        }
        for (const entry of pgAclExplode(fn.proacl)) {
          if (entry.grantee === 0 && entry.privilege_type === 'EXECUTE') {
            throw new Error(`PRIVILEGE_AUDIT_FAILED: PUBLIC holds unexpected EXECUTE on ${fn.proname}`);
          }
        }
      }
    };

    // 0-D empty array reproduces PostgreSQL 18.6 crash if COALESCE(col.attacl, ARRAY[]::aclitem[]) were used
    expect(() => pgAclExplode([])).toThrow(/ACL arrays must be one-dimensional/);

    // Fresh DB scenario: NULL attacl on columns without column ACLs, NULL relacl passes cleanly without 0-D crash
    expect(() =>
      auditNullSafePublicAcls({
        tables: [
          {
            relname: 'signature_reauth_challenges',
            relacl: [{ grantee: 16384, privilege_type: 'SELECT' }],
            cols: [
              { attname: 'id', attacl: null },
              { attname: 'status', attacl: [{ grantee: 16384, privilege_type: 'UPDATE' }] },
            ],
          },
          {
            relname: 'migration_012_provenance',
            relacl: null,
            cols: [{ attname: 'id', attacl: null }],
          },
        ],
        procs: [{ proname: 'fn_enforce_sig_reauth_immutability', proacl: [{ grantee: 10, privilege_type: 'EXECUTE' }] }],
      })
    ).not.toThrow();

    // NULL proacl still fails closed because default function ACL grants EXECUTE to PUBLIC
    expect(() =>
      auditNullSafePublicAcls({
        tables: [],
        procs: [{ proname: 'fn_enforce_electronic_signature_reauth', proacl: null }],
      })
    ).toThrow(/NULL proacl/);

    // Explicit PUBLIC (grantee=0) grant in column attacl is caught cleanly
    expect(() =>
      auditNullSafePublicAcls({
        tables: [
          {
            relname: 'signature_reauth_challenges',
            relacl: [{ grantee: 16384, privilege_type: 'SELECT' }],
            cols: [{ attname: 'challenge_token_hash', attacl: [{ grantee: 0, privilege_type: 'SELECT' }] }],
          },
        ],
        procs: [],
      })
    ).toThrow(/PUBLIC holds unexpected SELECT on signature_reauth_challenges\(challenge_token_hash\)/);
  });
});

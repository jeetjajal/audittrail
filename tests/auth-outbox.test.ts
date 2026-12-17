import crypto from 'crypto';
import { Pool, PoolClient } from 'pg';
import {
  AuthConfig,
  AuthContextService,
  AuthServiceError,
  EmailOutboxRecord,
  EmailOutboxRepository,
  EmailOutboxService,
  MockEmailProvider,
  OutboxCrypto,
  PasswordAuthService,
  PasswordService,
  SecurityLogger,
  TokenService,
  buildAuthConfigFromEnv,
  computeRetryDelayMs,
  decodeOutboxKeyMaterial,
  validateAuthConfig,
} from '../src/auth';

const KEY_V1 = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const KEY_V2 = Buffer.from('fedcba9876543210fedcba9876543210').toString('base64');
const ORG_A = '11111111-aaaa-4111-8111-111111111111';
const ORG_B = '22222222-bbbb-4222-8222-222222222222';
const USER_A = '33333333-aaaa-4333-8333-333333333333';
const USER_B = '44444444-bbbb-4444-8444-444444444444';

/**
 * Stateful PostgreSQL simulator faithfully modeling migration 011 semantics:
 * FORCE RLS (app.current_organization_id), transactional staging/rollback,
 * UNIQUE (organization_id, idempotency_key), FOR UPDATE SKIP LOCKED locks,
 * and routing-only fn_email_outbox_list_due_tenants().
 */
class InMemoryOutboxDatabase {
  public outboxRows = new Map<string, EmailOutboxRecord>();
  public organizations = new Map<string, { id: string; name: string; slug: string; is_active: boolean }>();
  public users = new Map<
    string,
    {
      id: string;
      organization_id: string;
      email: string;
      full_name: string;
      is_active: boolean;
      email_verified_at: Date | null;
    }
  >();
  public credentials = new Map<
    string,
    { id: string; organization_id: string; user_id: string; email: string; password_hash: string }
  >();
  public actionTokens = new Map<
    string,
    {
      id: string;
      organization_id: string;
      user_id: string;
      token_type: 'EMAIL_VERIFY' | 'PASSWORD_RESET';
      token_hash: string;
      expires_at: Date;
      consumed_at: Date | null;
    }
  >();
  public lockedOutboxIds = new Set<string>();

  private cloneOutbox(r: EmailOutboxRecord): EmailOutboxRecord {
    return {
      ...r,
      nextAttemptAt: new Date(r.nextAttemptAt),
      processingStartedAt: r.processingStartedAt ? new Date(r.processingStartedAt) : null,
      sentAt: r.sentAt ? new Date(r.sentAt) : null,
      createdAt: new Date(r.createdAt),
      updatedAt: new Date(r.updatedAt),
    };
  }

  private toDbRow(r: EmailOutboxRecord) {
    return {
      id: r.id,
      organization_id: r.organizationId,
      user_id: r.userId,
      template_type: r.templateType,
      recipient_email: r.recipientEmail,
      encrypted_payload: r.encryptedPayload,
      idempotency_key: r.idempotencyKey,
      status: r.status,
      attempt_count: r.attemptCount,
      max_attempts: r.maxAttempts,
      next_attempt_at: r.nextAttemptAt,
      processing_started_at: r.processingStartedAt,
      provider_message_id: r.providerMessageId,
      last_error: r.lastError,
      sent_at: r.sentAt,
      created_at: r.createdAt,
      updated_at: r.updatedAt,
    };
  }

  public createPoolProxy(): Pool {
    const db = this;
    const executeNonTxQuery = async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM fn_email_outbox_list_due_tenants')) {
        const limit = Number(params[0] ?? 25);
        const staleSecs = Number(params[1] ?? 120);
        const now = Date.now();
        const dueOrgs = new Set<string>();
        for (const r of db.outboxRows.values()) {
          const isDuePending =
            r.status === 'PENDING' && r.nextAttemptAt.getTime() <= now && r.attemptCount < r.maxAttempts;
          const isStaleProcessing =
            r.status === 'PROCESSING' &&
            r.processingStartedAt !== null &&
            r.processingStartedAt.getTime() <= now - staleSecs * 1000;
          if (isDuePending || isStaleProcessing) {
            const org = db.organizations.get(r.organizationId);
            if (!org || org.is_active) {
              dueOrgs.add(r.organizationId);
            }
          }
          if (dueOrgs.size >= limit) break;
        }
        return { rows: [...dueOrgs].map((id) => ({ organization_id: id })) };
      }

      if (sql.includes('FROM fn_auth_lookup_user_by_email')) {
        const targetEmail = String(params[0] ?? '').trim().toLowerCase();
        for (const c of db.credentials.values()) {
          if (c.email.toLowerCase() === targetEmail) {
            const u = db.users.get(c.user_id)!;
            return {
              rows: [
                {
                  organization_id: c.organization_id,
                  user_id: c.user_id,
                  is_active: u.is_active,
                  email_verified_at: u.email_verified_at,
                },
              ],
            };
          }
        }
        return { rows: [] };
      }

      if (sql.includes('FROM fn_auth_lookup_action_token')) {
        const [tokenType, tokenHash] = params as [string, string];
        for (const t of db.actionTokens.values()) {
          if (t.token_type === tokenType && t.token_hash === tokenHash && t.consumed_at === null) {
            return { rows: [{ organization_id: t.organization_id, user_id: t.user_id }] };
          }
        }
        return { rows: [] };
      }

      return { rows: [] };
    };

    return {
      query: executeNonTxQuery,
    } as unknown as Pool;
  }

  public createTenantTxRunner() {
    const db = this;

    return async <T>(
      organizationId: string,
      callback: (client: PoolClient) => Promise<T>
    ): Promise<T> => {
      // Stage transaction writes and locks; commit copies staged state to db atomically
      const stagedOutbox = new Map<string, EmailOutboxRecord>();
      for (const [k, v] of db.outboxRows.entries()) {
        stagedOutbox.set(k, db.cloneOutbox(v));
      }
      const stagedOrgs = new Map(db.organizations);
      const stagedUsers = new Map(db.users);
      const stagedCreds = new Map(db.credentials);
      const stagedTokens = new Map(db.actionTokens);
      const acquiredLocks = new Set<string>();
      const activeRlsOrgId = organizationId;

      const fakeClient = {
        query: async (rawSql: string, params: unknown[] = []) => {
          const sql = rawSql.replace(/\s+/g, ' ').trim();
          // Enforce FORCE RLS check: every outbox query requires matching activeRlsOrgId
          if (sql.includes('INSERT INTO email_outbox')) {
            const [id, orgId, userId, templateType, recipientEmail, encryptedPayload, idempotencyKey, maxAttempts] =
              params as [
                string,
                string,
                string,
                EmailOutboxRecord['templateType'],
                string,
                string,
                string,
                number,
              ];
            if (orgId !== activeRlsOrgId) {
              throw new Error('new row violates row-level security policy for table "email_outbox"');
            }
            for (const existing of stagedOutbox.values()) {
              if (existing.organizationId === orgId && existing.idempotencyKey === idempotencyKey) {
                return { rows: [] };
              }
            }
            const now = new Date();
            const rec: EmailOutboxRecord = {
              id,
              organizationId: orgId,
              userId,
              templateType,
              recipientEmail,
              encryptedPayload,
              idempotencyKey,
              status: 'PENDING',
              attemptCount: 0,
              maxAttempts,
              nextAttemptAt: now,
              processingStartedAt: null,
              providerMessageId: null,
              lastError: null,
              sentAt: null,
              createdAt: now,
              updatedAt: now,
            };
            stagedOutbox.set(id, rec);
            return { rows: [db.toDbRow(rec)] };
          }

          if (sql.includes('FROM email_outbox') && sql.includes('idempotency_key = $2')) {
            const [orgId, key] = params as [string, string];
            const found = [...stagedOutbox.values()].find(
              (r) => r.organizationId === activeRlsOrgId && r.organizationId === orgId && r.idempotencyKey === key
            );
            return { rows: found ? [db.toDbRow(found)] : [] };
          }

          if (sql.includes("SET status = 'FAILED'") && sql.includes('attempt_count >= max_attempts')) {
            const [orgId, staleSecs] = params as [string, number];
            const cutoff = Date.now() - staleSecs * 1000;
            for (const r of stagedOutbox.values()) {
              if (
                r.organizationId === activeRlsOrgId &&
                r.organizationId === orgId &&
                r.status === 'PROCESSING' &&
                r.processingStartedAt &&
                r.processingStartedAt.getTime() <= cutoff &&
                r.attemptCount >= r.maxAttempts
              ) {
                r.status = 'FAILED';
                r.lastError = r.lastError || 'STALE_PROCESSING_MAX_ATTEMPTS_EXCEEDED';
                r.processingStartedAt = null;
                r.updatedAt = new Date();
              }
            }
            return { rows: [] };
          }

          if (sql.includes('FOR UPDATE SKIP LOCKED')) {
            const [orgId, batchSize, staleSecs] = params as [string, number, number];
            const now = Date.now();
            const cutoff = now - staleSecs * 1000;
            const candidates = [...stagedOutbox.values()]
              .filter(
                (r) =>
                  r.organizationId === activeRlsOrgId &&
                  r.organizationId === orgId &&
                  !db.lockedOutboxIds.has(r.id) &&
                  r.attemptCount < r.maxAttempts &&
                  ((r.status === 'PENDING' && r.nextAttemptAt.getTime() <= now) ||
                    (r.status === 'PROCESSING' &&
                      r.processingStartedAt !== null &&
                      r.processingStartedAt.getTime() <= cutoff))
              )
              .sort((a, b) => a.nextAttemptAt.getTime() - b.nextAttemptAt.getTime())
              .slice(0, batchSize);

            const claimedRows = [];
            for (const c of candidates) {
              db.lockedOutboxIds.add(c.id);
              acquiredLocks.add(c.id);
              c.status = 'PROCESSING';
              c.attemptCount += 1;
              c.processingStartedAt = new Date();
              c.updatedAt = new Date();
              claimedRows.push(db.toDbRow(c));
            }
            return { rows: claimedRows };
          }

          if (sql.includes("SET status = 'SENT'")) {
            const [orgId, outboxId, msgId] = params as [string, string, string];
            const row = stagedOutbox.get(outboxId);
            if (row && row.organizationId === activeRlsOrgId && row.organizationId === orgId) {
              row.status = 'SENT';
              row.sentAt = new Date();
              row.processingStartedAt = null;
              row.providerMessageId = msgId;
              row.lastError = null;
              row.updatedAt = new Date();
            }
            return { rows: [] };
          }

          if (sql.includes("SET status = 'PENDING'")) {
            const [orgId, outboxId, nextAttemptAt, errMsg] = params as [string, string, Date, string];
            const row = stagedOutbox.get(outboxId);
            if (row && row.organizationId === activeRlsOrgId && row.organizationId === orgId) {
              row.status = 'PENDING';
              row.nextAttemptAt = new Date(nextAttemptAt);
              row.processingStartedAt = null;
              row.lastError = errMsg;
              row.updatedAt = new Date();
            }
            return { rows: [] };
          }

          if (sql.includes("SET status = 'FAILED'") && sql.includes('WHERE organization_id = $1 AND id = $2')) {
            const [orgId, outboxId, errMsg] = params as [string, string, string];
            const row = stagedOutbox.get(outboxId);
            if (row && row.organizationId === activeRlsOrgId && row.organizationId === orgId) {
              row.status = 'FAILED';
              row.processingStartedAt = null;
              row.lastError = errMsg;
              row.updatedAt = new Date();
            }
            return { rows: [] };
          }

          if (sql.includes('DELETE FROM email_outbox')) {
            const [orgId, sentDays, failedDays] = params as [string, number, number];
            const sentCutoff = Date.now() - sentDays * 86400 * 1000;
            const failedCutoff = Date.now() - failedDays * 86400 * 1000;
            const deleted: { id: string }[] = [];
            for (const [id, r] of stagedOutbox.entries()) {
              if (r.organizationId !== activeRlsOrgId || r.organizationId !== orgId) continue;
              const delSent =
                r.status === 'SENT' && (r.sentAt ?? r.updatedAt).getTime() < sentCutoff;
              const delFailed = r.status === 'FAILED' && r.updatedAt.getTime() < failedCutoff;
              if (delSent || delFailed) {
                stagedOutbox.delete(id);
                deleted.push({ id });
              }
            }
            return { rows: deleted };
          }

          // Auth flow queries (organizations, users, credentials, action tokens)
          if (sql.includes('INSERT INTO organizations')) {
            const [id, name, slug] = params as [string, string, string];
            stagedOrgs.set(id, { id, name, slug, is_active: true });
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO users')) {
            const [id, orgId, email, fullName] = params as [string, string, string, string];
            stagedUsers.set(id, {
              id,
              organization_id: orgId,
              email,
              full_name: fullName,
              is_active: true,
              email_verified_at: null,
            });
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO user_password_credentials')) {
            const [orgId, userId, email, hash] = params as [string, string, string, string];
            stagedCreds.set(userId, {
              id: crypto.randomUUID(),
              organization_id: orgId,
              user_id: userId,
              email,
              password_hash: hash,
            });
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO auth_action_tokens')) {
            const [orgId, userId, tokenHash, expiresAt] = params as [string, string, string, Date];
            const tokenType = sql.includes("'PASSWORD_RESET'") ? 'PASSWORD_RESET' : 'EMAIL_VERIFY';
            const id = crypto.randomUUID();
            stagedTokens.set(id, {
              id,
              organization_id: orgId,
              user_id: userId,
              token_type: tokenType,
              token_hash: tokenHash,
              expires_at: new Date(expiresAt),
              consumed_at: null,
            });
            return { rows: [] };
          }
          if (sql.includes('u.is_active AS user_active') && sql.includes('o.is_active AS org_active')) {
            const [orgId, userId] = params as [string, string];
            const u = stagedUsers.get(userId);
            const o = stagedOrgs.get(orgId);
            if (u && o && u.organization_id === orgId) {
              return { rows: [{ user_active: u.is_active, org_active: o.is_active }] };
            }
            return { rows: [] };
          }
          if (sql.includes('FROM users') && sql.includes('email_verified_at')) {
            const [orgId, userId] = params as [string, string];
            const u = stagedUsers.get(userId);
            if (u && u.organization_id === orgId && u.is_active) {
              return { rows: [{ full_name: u.full_name, email_verified_at: u.email_verified_at }] };
            }
            return { rows: [] };
          }
          if (sql.includes('FROM users') && sql.includes('SELECT full_name')) {
            const [orgId, userId] = params as [string, string];
            const u = stagedUsers.get(userId);
            if (u && u.organization_id === orgId && u.is_active) {
              return { rows: [{ full_name: u.full_name }] };
            }
            return { rows: [] };
          }
          if (sql.includes('SELECT email, full_name FROM users')) {
            const [orgId, userId] = params as [string, string];
            const u = stagedUsers.get(userId);
            if (u && u.organization_id === orgId) {
              return { rows: [{ email: u.email, full_name: u.full_name }] };
            }
            return { rows: [] };
          }
          if (sql.includes('FROM auth_action_tokens') && sql.includes('FOR UPDATE')) {
            const [orgId, userId, tokenHash] = params as [string, string, string];
            const tokenType = sql.includes("'PASSWORD_RESET'") ? 'PASSWORD_RESET' : 'EMAIL_VERIFY';
            const t = [...stagedTokens.values()].find(
              (x) =>
                x.organization_id === orgId &&
                x.user_id === userId &&
                x.token_type === tokenType &&
                x.token_hash === tokenHash
            );
            return { rows: t ? [t] : [] };
          }
          if (sql.includes('UPDATE auth_action_tokens') && sql.includes('WHERE organization_id = $1 AND id = $2')) {
            const [orgId, id] = params as [string, string];
            const t = stagedTokens.get(id);
            if (t && t.organization_id === orgId && t.consumed_at === null) {
              t.consumed_at = new Date();
              return { rows: [{ id }] };
            }
            return { rows: [] };
          }
          if (sql.includes('UPDATE auth_action_tokens')) {
            const [orgId, userId] = params as [string, string];
            for (const t of stagedTokens.values()) {
              if (t.organization_id === orgId && t.user_id === userId && t.consumed_at === null) {
                t.consumed_at = new Date();
              }
            }
            return { rows: [] };
          }
          if (sql.includes('UPDATE users') && sql.includes('email_verified_at')) {
            const [orgId, userId] = params as [string, string];
            const u = stagedUsers.get(userId);
            if (u && u.organization_id === orgId) {
              u.email_verified_at = u.email_verified_at ?? new Date();
            }
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO audit_events')) {
            return {
              rows: [
                {
                  id: crypto.randomUUID(),
                  sequence_number: '1',
                  event_hash: crypto.randomBytes(32).toString('hex'),
                },
              ],
            };
          }

          if (sql.includes('UPDATE user_password_credentials')) {
            const [orgId, userId, hash] = params as [string, string, string];
            const c = stagedCreds.get(userId);
            if (c && c.organization_id === orgId) {
              c.password_hash = hash;
            }
            return { rows: [] };
          }

          return { rows: [] };
        },
      } as unknown as PoolClient;

      try {
        const result = await callback(fakeClient);
        db.outboxRows = stagedOutbox;
        db.organizations = stagedOrgs;
        db.users = stagedUsers;
        db.credentials = stagedCreds;
        db.actionTokens = stagedTokens;
        return result;
      } finally {
        for (const lockId of acquiredLocks) {
          db.lockedOutboxIds.delete(lockId);
        }
      }
    };
  }
}

describe('AuditTrail AI — Phase B2.1 Durable Transactional Email Outbox', () => {
  describe('OutboxCrypto (AES-256-GCM, AAD Binding & Key Rotation)', () => {
    it('encrypts and decrypts payloads cleanly with v1:<kid>:<iv>:<tag>:<ciphertext> envelope', () => {
      const cryptoSvc = new OutboxCrypto({
        activeKeyId: 'v1-primary',
        activeKey: KEY_V1,
      });

      const aad = {
        organizationId: ORG_A,
        userId: USER_A,
        templateType: 'EMAIL_VERIFY' as const,
        idempotencyKey: 'verify-123',
      };
      const secretUrl = 'https://app.audittrail.ai/verify-email?token=super-secret-raw-token';
      const envelope = cryptoSvc.encrypt(
        { actionUrl: secretUrl, recipientName: 'Alice', expiresInMinutes: 60 },
        aad
      );

      expect(envelope.startsWith('v1:v1-primary:')).toBe(true);
      expect(envelope.split(':')).toHaveLength(5);
      expect(envelope).not.toContain('super-secret-raw-token');
      expect(envelope).not.toContain('Alice');

      const decrypted = cryptoSvc.decrypt(envelope, aad);
      expect(decrypted.actionUrl).toBe(secretUrl);
      expect(decrypted.recipientName).toBe('Alice');
      expect(decrypted.expiresInMinutes).toBe(60);
    });

    it('rejects tampered ciphertext, tampered auth tag, incorrect AAD, and wrong/missing keys fail-closed', () => {
      const cryptoSvc = new OutboxCrypto({ activeKeyId: 'v1-primary', activeKey: KEY_V1 });
      const wrongKeySvc = new OutboxCrypto({ activeKeyId: 'v1-primary', activeKey: KEY_V2 });
      const aad = {
        organizationId: ORG_A,
        userId: USER_A,
        templateType: 'PASSWORD_RESET' as const,
        idempotencyKey: 'reset-1',
      };

      const envelope = cryptoSvc.encrypt({ actionUrl: 'https://app.audittrail.ai/reset?token=abc' }, aad);
      const parts = envelope.split(':');

      // Tampered ciphertext
      const flippedCipher = parts[4].slice(0, -2) + (parts[4].endsWith('AA') ? 'BB' : 'AA');
      expect(() => cryptoSvc.decrypt([parts[0], parts[1], parts[2], parts[3], flippedCipher].join(':'), aad)).toThrow(
        AuthServiceError
      );

      // Tampered GCM tag
      const flippedTag = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA');
      expect(() => cryptoSvc.decrypt([parts[0], parts[1], parts[2], flippedTag, parts[4]].join(':'), aad)).toThrow(
        AuthServiceError
      );

      // Incorrect AAD binding (cross-tenant, cross-user, or template swap)
      expect(() => cryptoSvc.decrypt(envelope, { ...aad, organizationId: ORG_B })).toThrow(AuthServiceError);
      expect(() => cryptoSvc.decrypt(envelope, { ...aad, userId: USER_B })).toThrow(AuthServiceError);
      expect(() => cryptoSvc.decrypt(envelope, { ...aad, templateType: 'EMAIL_VERIFY' })).toThrow(
        AuthServiceError
      );
      expect(() => cryptoSvc.decrypt(envelope, { ...aad, idempotencyKey: 'reset-2' })).toThrow(AuthServiceError);

      // Incorrect key material
      expect(() => wrongKeySvc.decrypt(envelope, aad)).toThrow(AuthServiceError);

      // Missing / invalid key material fail-closed
      expect(() => decodeOutboxKeyMaterial('', 'test')).toThrow(AuthServiceError);
      expect(() => decodeOutboxKeyMaterial(Buffer.from('too-short').toString('base64'), 'test')).toThrow(
        AuthServiceError
      );

      // Worker configuration validation must fail closed if workerEnabled=true without encryption key
      const badCfg = buildAuthConfigFromEnv({
        AUTH_STANDALONE_ENABLED: 'true',
        AUTH_JWT_SECRET: 'valid-signing-secret-with-32-plus-characters!!',
        EMAIL_OUTBOX_WORKER_ENABLED: 'true',
      });
      expect(() => validateAuthConfig(badCfg)).toThrow(AuthServiceError);
    });

    it('supports explicit key rotation while rejecting unknown key IDs without fallback', () => {
      const aad = {
        organizationId: ORG_A,
        userId: USER_A,
        templateType: 'EMAIL_VERIFY' as const,
        idempotencyKey: 'rot-1',
      };

      const v1Only = new OutboxCrypto({ activeKeyId: 'k1', activeKey: KEY_V1 });
      const oldEnvelope = v1Only.encrypt({ actionUrl: 'https://app.audittrail.ai/verify?token=old' }, aad);

      const rotated = new OutboxCrypto({
        activeKeyId: 'k2',
        activeKey: KEY_V2,
        previousKeys: { k1: KEY_V1 },
      });
      const newEnvelope = rotated.encrypt({ actionUrl: 'https://app.audittrail.ai/verify?token=new' }, aad);

      expect(newEnvelope.startsWith('v1:k2:')).toBe(true);
      expect(rotated.decrypt(oldEnvelope, aad).actionUrl).toBe('https://app.audittrail.ai/verify?token=old');
      expect(rotated.decrypt(newEnvelope, aad).actionUrl).toBe('https://app.audittrail.ai/verify?token=new');

      // Unknown kid must never silently fall back to k2 or k1
      const v2Only = new OutboxCrypto({ activeKeyId: 'k2', activeKey: KEY_V2 });
      expect(() => v2Only.decrypt(oldEnvelope, aad)).toThrow(AuthServiceError);
    });
  });

  describe('OutboxRepository & EmailOutboxService Worker Semantics', () => {
    it('enforces atomic enqueue, rollback, duplicate idempotency key, and cross-tenant RLS isolation', async () => {
      const db = new InMemoryOutboxDatabase();
      const repo = new EmailOutboxRepository(db.createPoolProxy(), db.createTenantTxRunner());
      const cryptoSvc = new OutboxCrypto({ activeKeyId: 'v1', activeKey: KEY_V1 });

      // Rollback discards enqueued outbox record cleanly
      await expect(
        db.createTenantTxRunner()(ORG_A, async (client) => {
          await repo.enqueueInTransaction(client, {
            organizationId: ORG_A,
            userId: USER_A,
            templateType: 'EMAIL_VERIFY',
            recipientEmail: 'a@example.com',
            encryptedPayload: cryptoSvc.encrypt(
              { actionUrl: 'https://app/v?token=rollback-tok' },
              { organizationId: ORG_A, userId: USER_A, templateType: 'EMAIL_VERIFY', idempotencyKey: 'k-rb' }
            ),
            idempotencyKey: 'k-rb',
            maxAttempts: 5,
          });
          throw new Error('SIMULATED_TX_FAILURE');
        })
      ).rejects.toThrow('SIMULATED_TX_FAILURE');
      expect(db.outboxRows.size).toBe(0);

      // Duplicate idempotency key in same tenant returns existing without inserting duplicate
      const res1 = await db.createTenantTxRunner()(ORG_A, async (client) =>
        repo.enqueueInTransaction(client, {
          organizationId: ORG_A,
          userId: USER_A,
          templateType: 'EMAIL_VERIFY',
          recipientEmail: 'a@example.com',
          encryptedPayload: cryptoSvc.encrypt(
            { actionUrl: 'https://app/v?token=tokA' },
            { organizationId: ORG_A, userId: USER_A, templateType: 'EMAIL_VERIFY', idempotencyKey: 'idem-1' }
          ),
          idempotencyKey: 'idem-1',
          maxAttempts: 5,
        })
      );
      const res2 = await db.createTenantTxRunner()(ORG_A, async (client) =>
        repo.enqueueInTransaction(client, {
          organizationId: ORG_A,
          userId: USER_A,
          templateType: 'EMAIL_VERIFY',
          recipientEmail: 'a@example.com',
          encryptedPayload: 'should-ignore-on-conflict',
          idempotencyKey: 'idem-1',
          maxAttempts: 5,
        })
      );
      expect(res1.inserted).toBe(true);
      expect(res2.inserted).toBe(false);
      expect(res2.record.id).toBe(res1.record.id);

      // Same idempotency key in Tenant B is allowed independently
      const resB = await db.createTenantTxRunner()(ORG_B, async (client) =>
        repo.enqueueInTransaction(client, {
          organizationId: ORG_B,
          userId: USER_B,
          templateType: 'EMAIL_VERIFY',
          recipientEmail: 'b@example.com',
          encryptedPayload: cryptoSvc.encrypt(
            { actionUrl: 'https://app/v?token=tokB' },
            { organizationId: ORG_B, userId: USER_B, templateType: 'EMAIL_VERIFY', idempotencyKey: 'idem-1' }
          ),
          idempotencyKey: 'idem-1',
          maxAttempts: 5,
        })
      );
      expect(resB.inserted).toBe(true);

      // Cross-tenant RLS prevents Tenant A transaction from inserting or claiming Tenant B jobs
      await expect(
        db.createTenantTxRunner()(ORG_A, async (client) =>
          repo.enqueueInTransaction(client, {
            organizationId: ORG_B,
            userId: USER_B,
            templateType: 'EMAIL_VERIFY',
            recipientEmail: 'b@example.com',
            encryptedPayload: 'cross-tenant-violates-rls',
            idempotencyKey: 'evil',
            maxAttempts: 5,
          })
        )
      ).rejects.toThrow(/row-level security/i);

      // Routing-only lookup exposes only org UUIDs (never payloads/emails)
      const dueOrgs = await repo.listDueTenantIds(10, 120);
      expect(dueOrgs.sort()).toEqual([ORG_A, ORG_B].sort());

      // Claiming for Tenant A never touches Tenant B
      const claimedA = await repo.claimTenantDueJobs(ORG_A, 10, 120);
      expect(claimedA).toHaveLength(1);
      expect(claimedA[0].organizationId).toBe(ORG_A);
      expect(db.outboxRows.get(resB.record.id)?.status).toBe('PENDING');
    });

    it('handles worker retries with backoff+jitter, permanent failure, ambiguous timeout, stale PROCESSING recovery, and zero secret log leaks', async () => {
      const db = new InMemoryOutboxDatabase();
      const repo = new EmailOutboxRepository(db.createPoolProxy(), db.createTenantTxRunner());
      const cryptoSvc = new OutboxCrypto({ activeKeyId: 'v1', activeKey: KEY_V1 });
      const mockProvider = new MockEmailProvider();
      const capturedLogs: Array<Record<string, unknown>> = [];
      const logger: SecurityLogger = {
        info: (p) => capturedLogs.push(p),
        warn: (p) => capturedLogs.push(p),
        error: (p) => capturedLogs.push(p),
      };

      const worker = new EmailOutboxService({
        repository: repo,
        crypto: cryptoSvc,
        emailProvider: mockProvider,
        outboxConfig: {
          pollIntervalMs: 5000,
          batchSize: 10,
          maxConcurrency: 2,
          maxAttempts: 4,
          staleAfterSeconds: 60,
          baseBackoffMs: 100,
          maxBackoffMs: 5000,
        },
        logger,
        randomFn: () => 0.5,
      });

      const secretTok = 'plain-token-never-in-logs-987654';
      // 1. Transient failure + Rate limit + Ambiguous timeout -> eventual idempotent SENT
      const job1 = await db.createTenantTxRunner()(ORG_A, async (client) =>
        worker.enqueueInTransaction(client, {
          organizationId: ORG_A,
          userId: USER_A,
          templateType: 'EMAIL_VERIFY',
          recipientEmail: 'retry@example.com',
          idempotencyKey: 'retry-job-1',
          payload: { actionUrl: `https://app/verify?token=${secretTok}`, expiresInMinutes: 60 },
        })
      );

      mockProvider.enqueueSimulatedOutcomes(
        'transient_failure',
        'ambiguous_timeout',
        'success'
      );

      // Attempt 1: transient failure -> PENDING backoff
      const m1 = await worker.processDueJobs();
      expect(m1.retriedCount).toBe(1);
      expect(db.outboxRows.get(job1.record.id)?.status).toBe('PENDING');
      expect(db.outboxRows.get(job1.record.id)?.lastError).toBe('EMAIL_PROVIDER_HTTP_503');

      // Make immediately due & Attempt 2: ambiguous timeout -> retried with same idempotencyKey
      db.outboxRows.get(job1.record.id)!.nextAttemptAt = new Date(Date.now() - 10);
      const m2 = await worker.processDueJobs();
      expect(m2.ambiguousTimeoutCount).toBe(1);
      expect(db.outboxRows.get(job1.record.id)?.lastError).toBe(
        'EMAIL_PROVIDER_HTTP_504_AMBIGUOUS_TIMEOUT'
      );

      // Attempt 3: succeeds & deduplicates to same messageId assigned during ambiguous timeout!
      db.outboxRows.get(job1.record.id)!.nextAttemptAt = new Date(Date.now() - 10);
      const m3 = await worker.processDueJobs();
      expect(m3.sentCount).toBe(1);
      const sentRow = db.outboxRows.get(job1.record.id)!;
      expect(sentRow.status).toBe('SENT');
      expect(sentRow.providerMessageId?.startsWith('mock-ambig-')).toBe(true);

      // 2. Permanent provider failure moves directly to terminal FAILED without exhausting retries
      const jobPerm = await db.createTenantTxRunner()(ORG_A, async (client) =>
        worker.enqueueInTransaction(client, {
          organizationId: ORG_A,
          userId: USER_A,
          templateType: 'PASSWORD_RESET',
          recipientEmail: 'perm@example.com',
          idempotencyKey: 'perm-job-2',
          payload: { actionUrl: `https://app/reset?token=${secretTok}`, expiresInMinutes: 15 },
        })
      );
      mockProvider.enqueueSimulatedOutcomes('permanent_failure');
      const mPerm = await worker.processDueJobs();
      expect(mPerm.failedCount).toBe(1);
      expect(db.outboxRows.get(jobPerm.record.id)?.status).toBe('FAILED');
      expect(db.outboxRows.get(jobPerm.record.id)?.attemptCount).toBe(1);

      // 3. Stale PROCESSING recovery reclaims stuck job
      const jobStale = await db.createTenantTxRunner()(ORG_A, async (client) =>
        worker.enqueueInTransaction(client, {
          organizationId: ORG_A,
          userId: USER_A,
          templateType: 'EMAIL_VERIFY',
          recipientEmail: 'stale@example.com',
          idempotencyKey: 'stale-job-3',
          payload: { actionUrl: `https://app/verify?token=${secretTok}`, expiresInMinutes: 60 },
        })
      );
      const rowStale = db.outboxRows.get(jobStale.record.id)!;
      rowStale.status = 'PROCESSING';
      rowStale.attemptCount = 1;
      rowStale.processingStartedAt = new Date(Date.now() - 300_000); // 5 min stale (> 60s)
      const mStale = await worker.processDueJobs();
      expect(mStale.sentCount).toBe(1);
      expect(db.outboxRows.get(jobStale.record.id)?.status).toBe('SENT');

      // Backoff jitter stays strictly bounded
      expect(computeRetryDelayMs(1, 1000, 10000, 0)).toBe(750);
      expect(computeRetryDelayMs(5, 1000, 10000, 1)).toBe(10000);

      // Zero plaintext token leakage in logs or DB outbox rows
      expect(JSON.stringify(capturedLogs)).not.toContain(secretTok);
      expect(JSON.stringify([...db.outboxRows.values()])).not.toContain(secretTok);
    });

    it('guarantees zero duplicate sends under concurrent worker claims', async () => {
      const db = new InMemoryOutboxDatabase();
      const txRunner = db.createTenantTxRunner();
      const repo1 = new EmailOutboxRepository(db.createPoolProxy(), txRunner);
      const repo2 = new EmailOutboxRepository(db.createPoolProxy(), txRunner);
      const cryptoSvc = new OutboxCrypto({ activeKeyId: 'v1', activeKey: KEY_V1 });
      const mockProvider = new MockEmailProvider();

      const w1 = new EmailOutboxService({
        repository: repo1,
        crypto: cryptoSvc,
        emailProvider: mockProvider,
        outboxConfig: {
          pollIntervalMs: 5000,
          batchSize: 5,
          maxConcurrency: 2,
          maxAttempts: 3,
          staleAfterSeconds: 120,
          baseBackoffMs: 100,
          maxBackoffMs: 1000,
        },
      });
      const w2 = new EmailOutboxService({
        repository: repo2,
        crypto: cryptoSvc,
        emailProvider: mockProvider,
        outboxConfig: {
          pollIntervalMs: 5000,
          batchSize: 5,
          maxConcurrency: 2,
          maxAttempts: 3,
          staleAfterSeconds: 120,
          baseBackoffMs: 100,
          maxBackoffMs: 1000,
        },
      });

      await txRunner(ORG_A, async (client) => {
        for (let i = 0; i < 6; i++) {
          await w1.enqueueInTransaction(client, {
            organizationId: ORG_A,
            userId: USER_A,
            templateType: 'EMAIL_VERIFY',
            recipientEmail: `conc-${i}@example.com`,
            idempotencyKey: `conc-${i}`,
            payload: { actionUrl: `https://app/v?token=conc-tok-${i}`, expiresInMinutes: 60 },
          });
        }
      });

      const [res1, res2] = await Promise.all([w1.processDueJobs(), w2.processDueJobs()]);
      expect(res1.sentCount + res2.sentCount).toBe(6);
      expect(mockProvider.getSentMessages()).toHaveLength(6);
    });

    it('integrates end-to-end with PasswordAuthService register, resend, forgotPassword, resetPassword notification, and graceful start/stop', async () => {
      const db = new InMemoryOutboxDatabase();
      const poolProxy = db.createPoolProxy();
      const txRunner = db.createTenantTxRunner();
      const repo = new EmailOutboxRepository(poolProxy, txRunner);
      const cryptoSvc = new OutboxCrypto({ activeKeyId: 'v1', activeKey: KEY_V1 });
      const mockProvider = new MockEmailProvider();

      const cfg: AuthConfig = buildAuthConfigFromEnv({
        AUTH_STANDALONE_ENABLED: 'true',
        AUTH_JWT_SECRET: 'phase-b21-test-jwt-secret-minimum-32-chars!!',
        AUTH_ARGON2_MEMORY_KIB: '4096',
        AUTH_OUTBOX_ENCRYPTION_KEY: KEY_V1,
        AUTH_OUTBOX_ENCRYPTION_KEY_ID: 'v1',
        EMAIL_OUTBOX_WORKER_ENABLED: 'true',
        EMAIL_OUTBOX_POLL_INTERVAL_MS: '60000',
        EMAIL_PROVIDER: 'mock',
        AUTH_FRONTEND_BASE_URL: 'https://audittrail-ui.vercel.app',
      });

      const outboxService = new EmailOutboxService({
        repository: repo,
        crypto: cryptoSvc,
        emailProvider: mockProvider,
        outboxConfig: cfg.outbox,
      });
      outboxService.start();

      try {
        const authService = new PasswordAuthService({
          pool: poolProxy,
          runInTenantTx: txRunner,
          passwordService: new PasswordService(cfg.argon2),
          tokenService: new TokenService({
            jwtSecret: cfg.jwtSecret!,
            jwtIssuer: cfg.jwtIssuer,
            jwtAudience: cfg.jwtAudience,
            accessTokenTtlSeconds: cfg.accessTokenTtlSeconds,
            refreshTokenTtlSeconds: cfg.refreshTokenTtlSeconds,
          }),
          authContextService: new AuthContextService(poolProxy, txRunner),
          emailProvider: mockProvider,
          authConfig: cfg,
          emailOutboxService: outboxService,
        });

        // 1. Register: DB outbox row committed, NO synchronous email sent until worker drains
        const email = 'outbox-e2e@example.com';
        const regRes = await authService.registerOrganization(
          {
            organizationName: 'Outbox E2E Org',
            email,
            password: 'StrongPassword!2026',
            fullName: 'Outbox Admin',
          },
          { idempotencyKey: 'req-reg-001' }
        );
        expect(regRes.status).toBe('VERIFICATION_REQUIRED');
        expect(db.outboxRows.size).toBe(1);

        // Drain async worker kick/tick
        await new Promise((r) => setTimeout(r, 30));
        expect(mockProvider.getSentMessages()).toHaveLength(1);
        expect(mockProvider.getSentMessages()[0].type).toBe('EMAIL_VERIFY');
        const verifyUrl = new URL(mockProvider.getSentMessages()[0].actionUrl!);
        const verifyTok = verifyUrl.searchParams.get('token')!;
        expect((await authService.verifyEmail(verifyTok)).verified).toBe(true);

        // 2. Forgot password -> enqueues PASSWORD_RESET -> worker sends -> resetPassword enqueues PASSWORD_RESET_NOTIFICATION
        await authService.forgotPassword(email);
        await new Promise((r) => setTimeout(r, 30));
        const resetMsg = mockProvider.getSentMessages().find((m) => m.type === 'PASSWORD_RESET')!;
        expect(resetMsg).toBeDefined();
        const resetTok = new URL(resetMsg.actionUrl!).searchParams.get('token')!;

        await authService.resetPassword({ token: resetTok, newPassword: 'NewStrongPass!2026' });
        await new Promise((r) => setTimeout(r, 30));
        const notifyMsg = mockProvider
          .getSentMessages()
          .find((m) => m.type === 'PASSWORD_RESET_NOTIFICATION');
        expect(notifyMsg).toBeDefined();
        expect(notifyMsg?.to).toBe(email);
      } finally {
        await outboxService.stop();
      }
    });
  });
});

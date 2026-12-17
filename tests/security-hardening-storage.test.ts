import crypto from 'crypto';
import { OutboxCrypto, buildAuthConfigFromEnv, validateAuthConfig } from '../src/auth';
import { AppConfig, config, validateDatabaseUrlConfig, validateProductionDeploymentConfig } from '../src/config';
import { S3Service, StorageServiceError } from '../src/services/s3-service';

const KEY_V1 = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';

describe('Security Hardening — R2 Storage, Outbox AAD & Production Config', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    S3Service.setClientForTesting(null);
    S3Service.clearMockStore();
  });

  it('fails closed in staging/production when R2/S3 storage is unconfigured', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.S3_ACCESS_KEY_ID;
    delete process.env.S3_SECRET_ACCESS_KEY;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;

    await expect(
      S3Service.generatePresignedUploadUrl({
        organizationId: ORG_ID,
        fileName: 'evidence.pdf',
        mimeType: 'application/pdf',
        sha256Checksum: 'a'.repeat(64),
        fileSizeBytes: 128,
      })
    ).rejects.toMatchObject({
      code: 'STORAGE_NOT_CONFIGURED',
      statusCode: 503,
    });
  });

  it('supports Cloudflare R2 auto region and rejects non-UUID key segments and spoofed magic bytes', () => {
    process.env.S3_ENDPOINT = 'https://account123.r2.cloudflarestorage.com';
    process.env.S3_REGION = 'auto';
    process.env.S3_BUCKET = 'audittrail-r2';

    const cfg = S3Service.buildClientConfig();
    expect(cfg.region).toBe('auto');
    expect(cfg.forcePathStyle).toBe(true);

    expect(() =>
      S3Service.parseAndAuthorizeTenantKey(ORG_ID, `evidence/${ORG_ID}/not-a-uuid/file.pdf`)
    ).toThrow(StorageServiceError);

    expect(() =>
      S3Service.verifyMagicBytes(Buffer.from('MZ_FAKE_EXE_PAYLOAD'), 'application/pdf')
    ).toThrow('does not match declared application/pdf signature');

    expect(() =>
      S3Service.verifyMagicBytes(Buffer.from('%PDF-1.7\n%Valid\n%%EOF'), 'application/pdf')
    ).not.toThrow();
  });

  it('binds recipientEmail in OutboxCrypto AAD and rejects tampered recipientEmail', () => {
    const outboxCrypto = new OutboxCrypto({
      activeKeyId: 'k1',
      activeKey: KEY_V1,
    });

    const envelope = outboxCrypto.encrypt(
      { actionUrl: 'https://app.audittrail.ai/verify?token=abc', recipientName: 'QA Lead' },
      {
        organizationId: ORG_ID,
        userId: USER_ID,
        templateType: 'EMAIL_VERIFY',
        idempotencyKey: 'idem-recipient-1',
        recipientEmail: 'qa.lead@example.com',
      }
    );

    const ok = outboxCrypto.decrypt(envelope, {
      organizationId: ORG_ID,
      userId: USER_ID,
      templateType: 'EMAIL_VERIFY',
      idempotencyKey: 'idem-recipient-1',
      recipientEmail: 'QA.LEAD@EXAMPLE.COM ',
    });
    expect(ok.recipientName).toBe('QA Lead');

    expect(() =>
      outboxCrypto.decrypt(envelope, {
        organizationId: ORG_ID,
        userId: USER_ID,
        templateType: 'EMAIL_VERIFY',
        idempotencyKey: 'idem-recipient-1',
        recipientEmail: 'attacker@evil.example',
      })
    ).toThrow();
  });

  it('rejects staleAfterSeconds <= requestTimeoutMs and enforces production deployment guard', () => {
    const badTimingCfg = buildAuthConfigFromEnv({
      EMAIL_OUTBOX_WORKER_ENABLED: 'true',
      AUTH_OUTBOX_ENCRYPTION_KEY: KEY_V1,
      EMAIL_PROVIDER_TIMEOUT_MS: '15000',
      EMAIL_OUTBOX_STALE_AFTER_SECONDS: '10',
    });
    expect(() => validateAuthConfig(badTimingCfg)).toThrow('outbox.staleAfterSeconds');

    const badProdCfg: AppConfig = {
      ...config,
      environment: 'production',
      allowInsecureDevHeaderBypass: false,
      databaseUrl: 'postgres://audittrail_app:x@db.internal:5432/audittrail',
      s3AccessKeyId: 'r2-key',
      s3SecretAccessKey: 'r2-secret',
      s3Bucket: 'r2-bucket',
      rateLimitRedisUrl: 'rediss://redis.internal:6380',
      requireDistributedRateLimit: true,
      auth: buildAuthConfigFromEnv({
        AUTH_STANDALONE_ENABLED: 'true',
        AUTH_JWT_SECRET: 'production-jwt-secret-at-least-32-chars!!',
        EMAIL_PROVIDER: 'mock',
      }),
    };
    expect(() => validateProductionDeploymentConfig(badProdCfg)).toThrow('EMAIL_PROVIDER=mock');
  });

  it('rejects audittrail_dev and privileged DB roles in staging/production without exposing credentials', () => {
    expect(() =>
      validateDatabaseUrlConfig('production', 'postgres://audittrail_app:SuperSecretPass99@db.internal:5432/audittrail_dev')
    ).toThrow(/audittrail_dev/);

    let leaked = '';
    try {
      validateDatabaseUrlConfig('staging', 'postgres://audittrailstaging_oseh_user:SuperSecretPass99@db.internal:5432/audittrail_staging');
    } catch (err) {
      leaked = (err as Error).message;
    }
    expect(leaked).toMatch(/unprivileged application role/);
    expect(leaked).not.toContain('SuperSecretPass99');

    expect(() =>
      validateDatabaseUrlConfig('staging', 'postgres://audittrail_app:ok@db.internal:5432/other_db')
    ).toThrow(/audittrail_staging/);

    expect(() =>
      validateDatabaseUrlConfig('staging', 'postgres://audittrail_app:ok@db.internal:5432/audittrail_staging')
    ).not.toThrow();

    expect(() => validateDatabaseUrlConfig('development', '')).not.toThrow();
  });
});

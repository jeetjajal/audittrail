import crypto from 'crypto';
import { Pool } from 'pg';
import {
  AuthCleanupService,
  AuthContextService,
  MockEmailProvider,
  PasswordAuthService,
  PasswordService,
  TokenService,
  buildAuthConfigFromEnv,
} from '../src/auth';
import { AppConfig, config, validateProductionDeploymentConfig } from '../src/config';
import {
  RedisRateLimitClient,
  createRedisRateLimitStore,
  validateDistributedRateLimitConfig,
} from '../src/middleware/redis-rate-limit';
import {
  ClamAvInstreamScannerAdapter,
  MalwareScanService,
  MalwareScannerAdapter,
  SignedCloudMalwareScannerAdapter,
  UnavailableMalwareScannerAdapter,
  buildMalwareScanJobKey,
  computeVerdictHmac,
} from '../src/services/malware-scanner-service';
import { S3Service } from '../src/services/s3-service';
import { buildServer } from '../src/server';
import { ForgeBridgeClient, ForgeBridgeProvider } from '../static/frontend/src/services/forge-bridge';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const DOC_ID = '44444444-4444-4444-8444-444444444444';
const DOC_VER_ID = '55555555-5555-4555-8555-555555555555';

describe('Pre-Live Remaining Security Controls (Forge Bridge, Change Password, Redis RL, Malware Scanner)', () => {
  it('resolves Forge session via mocked @forge/bridge provider and fails closed when context is incomplete', async () => {
    const validProvider: ForgeBridgeProvider = {
      view: {
        getContext: async () => ({ cloudId: 'cloud-1', accountId: 'acct-1' }),
      },
      invoke: (async (fnKey: string) => {
        if (fnKey === 'getContext') {
          return { context: { installationId: 'inst-1' } };
        }
        if (fnKey === 'getBackendBaseUrl') {
          return { baseUrl: 'https://audittrail-backend.onrender.com' };
        }
        return {};
      }) as ForgeBridgeProvider['invoke'],
      getInvocationToken: async () => 'fit.header.sig',
    };

    const session = await ForgeBridgeClient.resolveForgeSession(validProvider);
    expect(session.mode).toBe('FORGE');
    expect(session.token).toBe('fit.header.sig');
    expect(session.context?.installationId).toBe('inst-1');
    expect(session.backendBaseUrl).toBe('https://audittrail-backend.onrender.com');

    const incompleteProvider: ForgeBridgeProvider = {
      view: { getContext: async () => ({ cloudId: 'cloud-only' }) },
      invoke: (async () => ({})) as ForgeBridgeProvider['invoke'],
    };
    const failedSession = await ForgeBridgeClient.resolveForgeSession(incompleteProvider);
    expect(failedSession.mode).toBe('UNAUTHENTICATED');
    expect(failedSession.token).toBeUndefined();
  });

  it('enforces Argon2id >= 19456 KiB in production/staging config validation', () => {
    const weakProdCfg: AppConfig = {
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
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_prod_1234567890',
        EMAIL_FROM_ADDRESS: 'noreply@example.com',
        AUTH_ARGON2_MEMORY_KIB: '4096',
      }),
    };

    expect(() => validateProductionDeploymentConfig(weakProdCfg)).toThrow('19456');
  });

  it('supports authenticated password change with session revocation and idempotent cleanup', async () => {
    const authCfg = buildAuthConfigFromEnv({
      AUTH_STANDALONE_ENABLED: 'true',
      AUTH_JWT_SECRET: 'unit-test-jwt-secret-at-least-32-chars-ok',
      AUTH_ARGON2_MEMORY_KIB: '4096',
    });

    const pwdSvc = new PasswordService(authCfg.argon2);
    const tokenSvc = new TokenService({
      jwtSecret: authCfg.jwtSecret!,
      jwtIssuer: authCfg.jwtIssuer,
      jwtAudience: authCfg.jwtAudience,
      accessTokenTtlSeconds: authCfg.accessTokenTtlSeconds,
      refreshTokenTtlSeconds: authCfg.refreshTokenTtlSeconds,
    });
    const oldHash = await pwdSvc.hashPassword('CurrentPass#2026!');

    const queries: string[] = [];
    const txRunner = async (_orgId: string, cb: any) =>
      cb({
        query: async (sql: string) => {
          queries.push(sql);
          if (sql.includes('FROM user_password_credentials c')) {
            return {
              rows: [{ id: 'cred-1', password_hash: oldHash, user_active: true, org_active: true }],
              rowCount: 1,
            };
          }
          if (sql.includes('FROM refresh_sessions')) {
            return { rows: [{ id: SESSION_ID }], rowCount: 1 };
          }
          if (sql.includes('UPDATE refresh_sessions')) {
            return { rows: [], rowCount: 2 };
          }
          if (sql.includes('INSERT INTO audit_events')) {
            return { rows: [{ id: 'evt-1', sequence_number: 1, event_hash: 'a'.repeat(64) }], rowCount: 1 };
          }
          return { rows: [], rowCount: 1 };
        },
      });

    const service = new PasswordAuthService({
      authConfig: authCfg,
      passwordService: pwdSvc,
      tokenService: tokenSvc,
      authContextService: new AuthContextService({} as Pool, txRunner as any),
      emailProvider: new MockEmailProvider(),
      runInTenantTx: txRunner as any,
      pool: {} as Pool,
    });

    await expect(
      service.changePassword(ORG_ID, USER_ID, {
        currentPassword: 'CurrentPass#2026!',
        newPassword: 'CurrentPass#2026!',
        sessionId: SESSION_ID,
      })
    ).rejects.toThrow('different');

    const changed = await service.changePassword(ORG_ID, USER_ID, {
      currentPassword: 'CurrentPass#2026!',
      newPassword: 'NewStrongPass#2026!',
      sessionId: SESSION_ID,
    });
    expect(changed).toEqual({ passwordChanged: true, sessionsRevoked: 2 });
    expect(queries.some((q) => q.includes("revoked_reason = 'PASSWORD_CHANGED'"))).toBe(true);

    const cleanup = new AuthCleanupService(
      (async (_orgId: string, cb: any) =>
        cb({
          query: async (sql: string) => {
            if (sql.includes('INSERT INTO audit_events')) {
              return { rows: [{ id: 'evt-clean', sequence_number: 2, event_hash: 'b'.repeat(64) }], rowCount: 1 };
            }
            return { rows: [{ id: '1' }, { id: '2' }, { id: '3' }], rowCount: 3 };
          },
        })) as any
    );
    const summary = await cleanup.purgeExpiredInTenant(ORG_ID, { retentionDays: 30, batchLimit: 100 });
    expect(summary).toEqual({
      organizationId: ORG_ID,
      refreshSessionsDeleted: 3,
      actionTokensDeleted: 3,
      outboxRowsDeleted: 3,
    });
  });

  it('enforces atomic Redis rate-limit store, fail-closed store outage, and TLS URL validation', async () => {
    expect(() =>
      validateDistributedRateLimitConfig('production', 'redis://redis.internal:6379', true)
    ).toThrow('rediss://');
    expect(() =>
      validateDistributedRateLimitConfig('staging', 'redis://redis.internal:6379', true)
    ).toThrow('rediss://');

    let count = 0;
    const mockRedis: RedisRateLimitClient = {
      eval: async () => {
        count += 1;
        return [count, 60000];
      },
    };
    const store = createRedisRateLimitStore(mockRedis, { timeWindowMs: 60000 });
    const first = await new Promise<{ current: number; ttl: number }>((resolve, reject) =>
      store.incr('k1', (err, res) => (err ? reject(err) : resolve(res!)))
    );
    expect(first.current).toBe(1);

    const failingRedis: RedisRateLimitClient = {
      eval: async () => {
        throw new Error('ECONNREFUSED');
      },
    };
    const failingStore = createRedisRateLimitStore(failingRedis);
    await expect(
      new Promise((resolve, reject) =>
        failingStore.incr('k1', (err, res) => (err ? reject(err) : resolve(res)))
      )
    ).rejects.toThrow('Distributed rate-limit store is unavailable');
  });

  it('fails closed in MalwareScanService when unconfigured or tampered, and blocks SCANNING downloads in production', async () => {
    const unavailable = new UnavailableMalwareScannerAdapter();
    await expect(unavailable.scanBuffer()).rejects.toThrow('Malware scanning service is not configured');

    const pdfBuf = Buffer.from('%PDF-1.4\n%test', 'utf8');
    const sha256 = crypto.createHash('sha256').update(pdfBuf).digest('hex');
    const storageKey = `evidence/${ORG_ID}/${DOC_VER_ID}/test.pdf`;
    await S3Service.uploadObjectBuffer({
      organizationId: ORG_ID,
      s3Key: storageKey,
      buffer: pdfBuf,
      mimeType: 'application/pdf',
    });

    const secret = 'scanner-verdict-hmac-secret-at-least-32-chars';
    const jobKey = buildMalwareScanJobKey(ORG_ID, DOC_VER_ID, sha256);

    const forgedAdapter: MalwareScannerAdapter = {
      scannerId: 'clamav-1',
      scanBuffer: async () => ({
        jobKey,
        verdict: 'CLEAN',
        scannerId: 'clamav-1',
        scannedAt: new Date().toISOString(),
        sha256,
        signatureHex: '00'.repeat(32),
      }),
    };

    const mockClient = {
      query: async (sql: string) => {
        if (sql.includes('FROM document_versions')) {
          return {
            rows: [{ id: DOC_VER_ID, virus_scan_status: 'SCANNING', sha256_checksum: sha256 }],
            rowCount: 1,
          };
        }
        if (sql.includes('INSERT INTO audit_events')) {
          return { rows: [{ id: 'evt-1', sequence_number: 1, event_hash: 'a'.repeat(64) }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    } as any;

    const forgedSvc = new MalwareScanService(forgedAdapter, secret);
    await expect(
      forgedSvc.processScanInTransaction(mockClient, {
        organizationId: ORG_ID,
        documentId: DOC_ID,
        documentVersionId: DOC_VER_ID,
        storageKey,
        expectedSha256: sha256,
        mimeType: 'application/pdf',
      })
    ).rejects.toThrow('Invalid or untrusted malware scanner verdict');

    const infectedVerdictBase = {
      jobKey,
      verdict: 'INFECTED' as const,
      scannerId: 'clamav-1',
      scannedAt: new Date().toISOString(),
      sha256,
    };
    const validInfectedAdapter: MalwareScannerAdapter = {
      scannerId: 'clamav-1',
      scanBuffer: async () => ({
        ...infectedVerdictBase,
        signatureHex: computeVerdictHmac(secret, infectedVerdictBase),
      }),
    };
    const validSvc = new MalwareScanService(validInfectedAdapter, secret);
    const res = await validSvc.processScanInTransaction(mockClient, {
      organizationId: ORG_ID,
      documentId: DOC_ID,
      documentVersionId: DOC_VER_ID,
      storageKey,
      expectedSha256: sha256,
      mimeType: 'application/pdf',
    });
    expect(res.status).toBe('INFECTED');

    // Verify production evidence download blocks SCANNING documents (fail-closed)
    const authCfg = buildAuthConfigFromEnv({
      AUTH_STANDALONE_ENABLED: 'true',
      AUTH_JWT_SECRET: 'unit-test-jwt-secret-at-least-32-chars-ok',
      EMAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_test_12345',
      EMAIL_FROM_ADDRESS: 'noreply@example.com',
    });
    const tokenSvc = new TokenService({
      jwtSecret: authCfg.jwtSecret!,
      jwtIssuer: authCfg.jwtIssuer,
      jwtAudience: authCfg.jwtAudience,
      accessTokenTtlSeconds: authCfg.accessTokenTtlSeconds,
      refreshTokenTtlSeconds: authCfg.refreshTokenTtlSeconds,
    });
    const jwt = await tokenSvc.signAccessToken({
      actorId: USER_ID,
      organizationId: ORG_ID,
      sessionId: SESSION_ID,
      authMethod: 'EMAIL_PASSWORD',
    });

    const app = buildServer({
      environmentOverride: 'production',
      authConfigOverride: authCfg,
      allowInsecureDevHeaderBypassOverride: false,
      rateLimitRedisClient: {
        eval: async () => [1, 60000],
      },
      runInTenantTxOverride: (async (_orgId: string, cb: any) =>
        cb({
          query: async (sql: string) => {
            if (sql.includes('FROM organizations')) {
              return { rows: [{ id: ORG_ID, is_active: true }] };
            }
            if (sql.includes('FROM users')) {
              return { rows: [{ id: USER_ID, is_active: true, atlassian_account_id: null }] };
            }
            if (sql.includes('FROM refresh_sessions')) {
              return { rows: [{ id: SESSION_ID }], rowCount: 1 };
            }
            if (sql.includes('JOIN roles')) {
              return { rows: [{ code: 'QUALITY_ENGINEER' }] };
            }
            if (sql.includes('JOIN role_permissions')) {
              return { rows: [{ code: 'evidence:read' }] };
            }
            if (sql.includes('FROM documents d')) {
              return {
                rows: [
                  {
                    id: DOC_ID,
                    document_code: 'DOC-1',
                    title: 'Evidence',
                    is_locked: true,
                    version_id: DOC_VER_ID,
                    file_name: 'test.pdf',
                    storage_s3_uri: `s3://bucket/${storageKey}`,
                    sha256_checksum: sha256,
                    mime_type: 'application/pdf',
                    file_size_bytes: 15,
                    virus_scan_status: 'SCANNING',
                  },
                ],
                rowCount: 1,
              };
            }
            return { rows: [], rowCount: 0 };
          },
        })) as any,
    });

    const dlRes = await app.inject({
      method: 'GET',
      url: `/api/v1/documents/${DOC_ID}/download-url`,
      headers: { authorization: `Bearer ${jwt.token}` },
    });
    expect(dlRes.statusCode).toBe(403);
    expect(dlRes.json().error).toBe('SCAN_VERIFICATION_REQUIRED');
    await app.close();
  });

  it('fails closed in ClamAV and Cloud malware adapters when unconfigured or non-HTTPS', async () => {
    const clam = new ClamAvInstreamScannerAdapter({
      host: '',
      verdictHmacSecret: 'short',
    });
    await expect(
      clam.scanBuffer(
        {
          organizationId: ORG_ID,
          documentId: DOC_ID,
          documentVersionId: DOC_VER_ID,
          storageKey: `evidence/${ORG_ID}/${DOC_VER_ID}/test.pdf`,
          expectedSha256: 'a'.repeat(64),
          mimeType: 'application/pdf',
        },
        Buffer.from('%PDF-1.4'),
        'a'.repeat(64)
      )
    ).rejects.toThrow('ClamAV scanner host or HMAC secret not configured');

    const cloud = new SignedCloudMalwareScannerAdapter({
      endpointUrl: 'http://insecure.example.com/scan',
      apiKey: 'secret',
    });
    await expect(
      cloud.scanBuffer(
        {
          organizationId: ORG_ID,
          documentId: DOC_ID,
          documentVersionId: DOC_VER_ID,
          storageKey: `evidence/${ORG_ID}/${DOC_VER_ID}/test.pdf`,
          expectedSha256: 'a'.repeat(64),
          mimeType: 'application/pdf',
        },
        Buffer.from('%PDF-1.4'),
        'a'.repeat(64)
      )
    ).rejects.toThrow('HTTPS endpoint and API key are required');
  });
});

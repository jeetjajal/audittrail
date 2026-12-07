import crypto from 'crypto';
import { Pool, PoolClient } from 'pg';
import { SignJWT } from 'jose';
import {
  AuthContext,
  AuthContextService,
  AuthServiceError,
  MockEmailProvider,
  PasswordService,
  ResendEmailProvider,
  SecurityLogger,
  TokenService,
  buildAuthConfigFromEnv,
  constantTimeEqual,
  createEmailProvider,
  generateOpaqueToken,
  hashTokenSha256,
  logSecurityEvent,
  redactSensitiveData,
  validateAuthConfig,
} from '../src/auth';
import { config } from '../src/config';
import { buildServer } from '../src/server';

const TEST_JWT_SECRET = 'phase-b1-test-signing-secret-minimum-32-chars!!';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';

describe('AuditTrail AI — Phase B1 Dual Authentication Foundation', () => {
  describe('1 & 2. PasswordService (Argon2id hashing & wrong-password rejection)', () => {
    const passwordService = new PasswordService({
      memoryCostKiB: 4096,
      timeCost: 2,
      parallelism: 1,
    });

    it('hashes passwords with Argon2id PHC format and verifies matching passwords', async () => {
      const secretInput = 'MedDevice!Compliance2026';
      const hash = await passwordService.hashPassword(secretInput);

      expect(hash.startsWith('$argon2id$')).toBe(true);
      await expect(passwordService.verifyPassword(hash, secretInput)).resolves.toBe(true);
    });

    it('rejects wrong passwords, empty inputs, and malformed hashes fail-closed', async () => {
      const hash = await passwordService.hashPassword('CorrectHorse!2026');

      await expect(passwordService.verifyPassword(hash, 'WrongHorse!2026')).resolves.toBe(false);
      await expect(passwordService.verifyPassword(hash, '')).resolves.toBe(false);
      await expect(passwordService.verifyPassword('$bcrypt$invalid', 'CorrectHorse!2026')).resolves.toBe(
        false
      );
      await expect(passwordService.verifyPassword('', 'CorrectHorse!2026')).resolves.toBe(false);
    });

    it('validates password strength policy cleanly without leaking input passwords', () => {
      expect(() => PasswordService.validatePasswordPolicy('ValidPass!2026')).not.toThrow();
      expect(() => PasswordService.validatePasswordPolicy('short1A')).toThrow(AuthServiceError);
      expect(() => PasswordService.validatePasswordPolicy('lowercaseonly123')).toThrow(AuthServiceError);
    });
  });

  describe('3 & 4. Secure Opaque Token Generation, SHA-256 Hashing & Constant-Time Comparison', () => {
    const tokenService = new TokenService({
      jwtSecret: TEST_JWT_SECRET,
      jwtIssuer: 'audittrail-ai',
      jwtAudience: 'audittrail-ai-api',
      accessTokenTtlSeconds: 900,
      refreshTokenTtlSeconds: 604800,
    });

    it('generates cryptographically strong unique refresh tokens with expected entropy and expiry', () => {
      const first = tokenService.generateRefreshToken();
      const second = tokenService.generateRefreshToken();

      expect(first.rawToken).not.toBe(second.rawToken);
      expect(first.tokenHash).not.toBe(second.tokenHash);
      expect(first.rawToken.length).toBeGreaterThanOrEqual(43);
      expect(first.tokenHash).toMatch(/^[a-f0-9]{64}$/);
      expect(first.expiresAt.getTime()).toBeGreaterThan(Date.now() + 600_000_000);
      expect(generateOpaqueToken(32)).toMatch(/^[A-Za-z0-9_-]+$/);
    });

    it('computes deterministic SHA-256 token hashes and verifies constant-time equality', () => {
      const raw = 'opaque-sample-token-value';
      const expectedHex = crypto.createHash('sha256').update(raw, 'utf8').digest('hex');

      expect(hashTokenSha256(raw)).toBe(expectedHex);
      expect(tokenService.hashToken(raw)).toBe(expectedHex);
      expect(constantTimeEqual(expectedHex, expectedHex)).toBe(true);
      expect(constantTimeEqual(expectedHex, expectedHex.replace(/^./, '0'))).toBe(false);
      expect(() => hashTokenSha256('')).toThrow(AuthServiceError);
    });
  });

  describe('5, 6 & 7. TokenService (JWT Signing, Verification, Expiry & Signature Rejection)', () => {
    const tokenService = new TokenService({
      jwtSecret: TEST_JWT_SECRET,
      jwtIssuer: 'audittrail-ai',
      jwtAudience: 'audittrail-ai-api',
      accessTokenTtlSeconds: 900,
      refreshTokenTtlSeconds: 604800,
    });

    it('signs and verifies short-lived access JWTs with normalized identity claims', async () => {
      const issued = await tokenService.signAccessToken({
        actorId: USER_ID,
        organizationId: ORG_ID,
        authMethod: 'EMAIL_PASSWORD',
        sessionId: SESSION_ID,
      });

      const verified = await tokenService.verifyAccessToken(issued.token);
      expect(verified.sub).toBe(USER_ID);
      expect(verified.orgId).toBe(ORG_ID);
      expect(verified.authMethod).toBe('EMAIL_PASSWORD');
      expect(verified.sid).toBe(SESSION_ID);
      expect(verified.jti).toBe(issued.jti);
      expect(verified.iss).toBe('audittrail-ai');
      expect(verified.aud).toBe('audittrail-ai-api');
    });

    it('rejects expired JWTs with TOKEN_EXPIRED', async () => {
      const expiredToken = await new SignJWT({
        orgId: ORG_ID,
        authMethod: 'ATLASSIAN_3LO',
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(USER_ID)
        .setIssuer('audittrail-ai')
        .setAudience('audittrail-ai-api')
        .setJti(crypto.randomUUID())
        .setIssuedAt(Math.floor(Date.now() / 1000) - 120)
        .setExpirationTime(Math.floor(Date.now() / 1000) - 10)
        .sign(new TextEncoder().encode(TEST_JWT_SECRET));

      await expect(tokenService.verifyAccessToken(expiredToken)).rejects.toMatchObject({
        code: 'TOKEN_EXPIRED',
        statusCode: 401,
      });
    });

    it('rejects tampered JWT signatures, wrong signing keys, and wrong issuer/audience', async () => {
      const issued = await tokenService.signAccessToken({
        actorId: USER_ID,
        organizationId: ORG_ID,
        authMethod: 'EMAIL_PASSWORD',
      });

      const parts = issued.token.split('.');
      const tamperedSig = parts[2].slice(0, -4) + (parts[2].endsWith('aaaa') ? 'bbbb' : 'aaaa');
      const tamperedToken = `${parts[0]}.${parts[1]}.${tamperedSig}`;

      await expect(tokenService.verifyAccessToken(tamperedToken)).rejects.toMatchObject({
        code: 'INVALID_TOKEN',
        statusCode: 401,
      });

      const otherKeyVerifier = new TokenService({
        jwtSecret: 'another-completely-different-signing-key-32chars!',
        jwtIssuer: 'audittrail-ai',
        jwtAudience: 'audittrail-ai-api',
        accessTokenTtlSeconds: 900,
        refreshTokenTtlSeconds: 604800,
      });

      await expect(otherKeyVerifier.verifyAccessToken(issued.token)).rejects.toMatchObject({
        code: 'INVALID_TOKEN',
        statusCode: 401,
      });
    });
  });

  describe('8. AuthContextService Validation & RLS-Scoped DB Resolution', () => {
    let localPool: Pool;

    beforeAll(() => {
      localPool = new Pool({
        connectionString: config.databaseUrl,
        max: 2,
        connectionTimeoutMillis: 5000,
      });
    });

    afterAll(async () => {
      await localPool.end();
    });

    it('validates normalized AuthContext fail-closed on malformed or untrusted fields', () => {
      const normalized = AuthContextService.normalizeContext({
        actorId: USER_ID,
        organizationId: ORG_ID,
        roles: ['QA_APPROVER', 'QA_APPROVER', 'ENGINEER'],
        permissions: ['capa:approve', 'incident:read', 'capa:approve'],
        authMethod: 'ATLASSIAN_3LO',
        authenticatedAt: new Date('2026-12-07T12:00:00Z'),
        atlassian: { cloudId: 'cloud-123', accountId: 'acc-123' },
      });

      expect(AuthContextService.validateAuthContext(normalized)).toBe(normalized);
      expect(normalized.roles).toEqual(['ENGINEER', 'QA_APPROVER']);
      expect(normalized.permissions).toEqual(['capa:approve', 'incident:read']);
      expect(Object.isFrozen(normalized)).toBe(true);

      expect(() =>
        AuthContextService.validateAuthContext({
          ...normalized,
          actorId: 'not-a-uuid',
        })
      ).toThrow(AuthServiceError);

      expect(() =>
        AuthContextService.validateAuthContext({
          ...normalized,
          organizationId: '',
        })
      ).toThrow(AuthServiceError);

      expect(() =>
        AuthContextService.validateAuthContext({
          ...normalized,
          authenticatedAt: new Date('invalid'),
        })
      ).toThrow(AuthServiceError);

      const badContext = {
        ...normalized,
        authMethod: 'HEADER_TRUST' as unknown as AuthContext['authMethod'],
      };
      expect(() => AuthContextService.validateAuthContext(badContext)).toThrow(AuthServiceError);
    });

    it('resolves seeded tenant actor roles/permissions strictly inside tenant transaction (PostgreSQL RLS)', async () => {
      const seedOrgId = 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';

      const runInIsolatedTx = async <T>(
        orgId: string,
        cb: (client: PoolClient) => Promise<T>
      ): Promise<T> => {
        const client = await localPool.connect();
        try {
          await client.query('BEGIN;');
          await client.query("SELECT set_config('app.current_organization_id', $1, true);", [orgId]);
          const result = await cb(client);
          await client.query('COMMIT;');
          return result;
        } catch (err) {
          await client.query('ROLLBACK;');
          throw err;
        } finally {
          client.release();
        }
      };

      const service = new AuthContextService(localPool, runInIsolatedTx);

      const seededUser = await runInIsolatedTx(seedOrgId, async (client) => {
        const res = await client.query<{ id: string }>(
          'SELECT id FROM users WHERE organization_id = $1 AND is_active = TRUE ORDER BY created_at ASC LIMIT 1;',
          [seedOrgId]
        );
        return res.rows[0];
      });

      expect(seededUser).toBeDefined();

      const ctx = await service.resolveAuthenticatedContext({
        organizationId: seedOrgId,
        actorId: seededUser.id,
        authMethod: 'FORGE',
      });

      expect(ctx.organizationId).toBe(seedOrgId);
      expect(ctx.actorId).toBe(seededUser.id);
      expect(ctx.authMethod).toBe('FORGE');
      expect(Array.isArray(ctx.roles)).toBe(true);
      expect(Array.isArray(ctx.permissions)).toBe(true);

      // Verify pre-auth lookup returns null cleanly for nonexistent credentials
      await expect(service.lookupUserByEmail('nonexistent-user@example.com')).resolves.toBeNull();
      await expect(service.lookupAtlassianIdentity('nonexistent-cloud', 'nonexistent-acc')).resolves.toBeNull();
      await expect(service.lookupActionToken('EMAIL_VERIFY', 'nonexistent-token')).resolves.toBeNull();
      await expect(service.lookupRefreshSession('nonexistent-refresh-token')).resolves.toBeNull();
    });
  });

  describe('9. Configuration Validation & Forge-Only Startup Compatibility', () => {
    it('allows Forge-only startup when optional standalone auth env vars are absent', async () => {
      const minimalEnv: NodeJS.ProcessEnv = {
        NODE_ENV: 'production',
        FORGE_APP_ID: 'c8b9d31e-4512-4cf0-8ef5-9a842f1b0a11',
      };

      const authCfg = buildAuthConfigFromEnv(minimalEnv);
      expect(authCfg.standaloneAuthEnabled).toBe(false);
      expect(authCfg.atlassianOAuth.enabled).toBe(false);
      expect(authCfg.email.provider).toBe('mock');
      expect(() => validateAuthConfig(authCfg)).not.toThrow();

      const app = buildServer();
      await app.ready();
      const healthRes = await app.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);
      await app.close();
    });

    it('rejects incomplete standalone or 3LO config without leaking secret strings', () => {
      const badStandalone = buildAuthConfigFromEnv({
        AUTH_STANDALONE_ENABLED: 'true',
        AUTH_JWT_SECRET: 'too-short-secret-value-xyz',
      });

      let caughtError: Error | undefined;
      try {
        validateAuthConfig(badStandalone);
      } catch (err) {
        caughtError = err as Error;
      }

      expect(caughtError).toBeInstanceOf(AuthServiceError);
      expect(caughtError?.message).not.toContain('too-short-secret-value-xyz');

      const badResend = buildAuthConfigFromEnv({
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 'your-resend-api-key',
      });
      expect(() => validateAuthConfig(badResend)).toThrow(AuthServiceError);
    });
  });

  describe('10. EmailProvider Abstraction (Mock & Fail-Closed Resend)', () => {
    it('records verification and password reset messages cleanly in MockEmailProvider', async () => {
      const cfg = buildAuthConfigFromEnv({ EMAIL_PROVIDER: 'mock' });
      const provider = createEmailProvider(cfg.email);
      expect(provider).toBeInstanceOf(MockEmailProvider);

      const mockProvider = provider as MockEmailProvider;
      const verifyResult = await mockProvider.sendVerificationEmail({
        to: 'qa@aegismedtech.com',
        recipientName: 'QA Lead',
        verificationUrl: 'https://app.audittrail.ai/verify?token=secret123',
        expiresInMinutes: 60,
        correlationId: 'corr-email-1',
      });
      const resetResult = await mockProvider.sendPasswordResetEmail({
        to: 'qa@aegismedtech.com',
        resetUrl: 'https://app.audittrail.ai/reset?token=reset456',
        expiresInMinutes: 15,
      });

      expect(verifyResult.provider).toBe('mock');
      expect(resetResult.provider).toBe('mock');
      expect(mockProvider.getSentMessages()).toHaveLength(2);
      expect(mockProvider.getSentMessages()[0].type).toBe('EMAIL_VERIFY');
      expect(mockProvider.getSentMessages()[1].type).toBe('PASSWORD_RESET');
    });

    it('fails closed in ResendEmailProvider when API key is missing or placeholder', async () => {
      const resend = new ResendEmailProvider({
        apiKey: undefined,
        fromAddress: 'no-reply@audittrail.ai',
      });

      await expect(
        resend.sendVerificationEmail({
          to: 'qa@aegismedtech.com',
          verificationUrl: 'https://app.audittrail.ai/verify?token=abc',
          expiresInMinutes: 30,
        })
      ).rejects.toMatchObject({ code: 'EMAIL_DELIVERY_FAILED' });
    });
  });

  describe('11. Secret Redaction & Security Event Logging', () => {
    it('strips passwords, JWTs, refresh tokens, OAuth codes, and API keys from logs and errors', async () => {
      const capturedLogs: Array<{ payload: Record<string, unknown>; msg?: string }> = [];
      const mockLogger: SecurityLogger = {
        info: (payload, msg) => capturedLogs.push({ payload, msg }),
        warn: (payload, msg) => capturedLogs.push({ payload, msg }),
        error: (payload, msg) => capturedLogs.push({ payload, msg }),
      };

      const rawPassword = 'SuperSecretPassword!99';
      const rawJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signaturepartvalue';
      const rawRefresh = 'refresh_secret_opaque_value_12345';

      logSecurityEvent(mockLogger, {
        eventType: 'AUTH_LOGIN_ATTEMPT',
        outcome: 'FAILURE',
        authMethod: 'EMAIL_PASSWORD',
        organizationId: ORG_ID,
        correlationId: 'corr-sec-1',
        reason: rawJwt,
        metadata: {
          password: rawPassword,
          refreshToken: rawRefresh,
          oauthCode: 'oauth-code-xyz',
          resendApiKey: 're_live_secret_123',
          safeCount: 1,
        },
      });

      expect(capturedLogs).toHaveLength(1);
      const serialized = JSON.stringify(capturedLogs[0]);
      expect(serialized).not.toContain(rawPassword);
      expect(serialized).not.toContain(rawJwt);
      expect(serialized).not.toContain(rawRefresh);
      expect(serialized).not.toContain('oauth-code-xyz');
      expect(serialized).not.toContain('re_live_secret_123');
      expect(serialized).toContain('[REDACTED]');

      const redacted = redactSensitiveData({ authorization: `Bearer ${rawJwt}`, nested: { ok: true } });
      expect(JSON.stringify(redacted)).not.toContain(rawJwt);

      const passwordService = new PasswordService({ memoryCostKiB: 4096, timeCost: 2, parallelism: 1 });
      let hashErrMsg = '';
      try {
        await passwordService.hashPassword('');
      } catch (err) {
        hashErrMsg = (err as Error).message;
      }
      expect(hashErrMsg).not.toContain('$argon2');
    });
  });
});

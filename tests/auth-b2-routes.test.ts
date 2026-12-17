import crypto from 'crypto';
import { FastifyInstance } from 'fastify';
import { Pool, PoolClient } from 'pg';
import { generateKeyPair, SignJWT } from 'jose';
import {
  AuthConfig,
  MockEmailProvider,
  TokenService,
  buildAuthConfigFromEnv,
} from '../src/auth';
import { config } from '../src/config';
import { buildServer } from '../src/server';
import { CSRF_COOKIE_NAME, REFRESH_COOKIE_NAME } from '../src/routes/auth';
import { validateTestDatabaseUrl } from './helpers/test-db-guard';

const TEST_JWT_SECRET = 'phase-b2-integration-jwt-signing-secret-32chars!!';

function createTestAuthConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  const base = buildAuthConfigFromEnv({
    AUTH_STANDALONE_ENABLED: 'true',
    AUTH_JWT_SECRET: TEST_JWT_SECRET,
    AUTH_JWT_ISSUER: 'audittrail-ai-test',
    AUTH_JWT_AUDIENCE: 'audittrail-ai-api-test',
    AUTH_ACCESS_TOKEN_TTL_SECONDS: '900',
    AUTH_REFRESH_TOKEN_TTL_SECONDS: '604800',
    AUTH_ARGON2_MEMORY_KIB: '4096',
    AUTH_ARGON2_TIME_COST: '2',
    AUTH_ARGON2_PARALLELISM: '1',
    AUTH_LOCKOUT_MAX_ATTEMPTS: '5',
    AUTH_LOCKOUT_BASE_MINUTES: '15',
    AUTH_LOCKOUT_MAX_MINUTES: '60',
    AUTH_RATE_LIMIT_WINDOW_MS: '60000',
    AUTH_RATE_LIMIT_REGISTER_MAX: '50',
    AUTH_RATE_LIMIT_LOGIN_MAX: '50',
    AUTH_RATE_LIMIT_VERIFY_EMAIL_MAX: '50',
    AUTH_RATE_LIMIT_REFRESH_MAX: '50',
    AUTH_RATE_LIMIT_FORGOT_PASSWORD_MAX: '50',
    AUTH_RATE_LIMIT_RESET_PASSWORD_MAX: '50',
    AUTH_RATE_LIMIT_LOGOUT_MAX: '50',
    EMAIL_PROVIDER: 'mock',
    AUTH_FRONTEND_BASE_URL: 'https://audittrail-ui.vercel.app',
    AUTH_ALLOWED_ORIGINS: 'https://audittrail-ui.vercel.app,http://localhost:3001',
  });

  return {
    ...base,
    ...overrides,
  };
}

function extractTokenFromActionUrl(actionUrl?: string): string {
  if (!actionUrl) {
    throw new Error('Missing actionUrl in mock email');
  }
  const url = new URL(actionUrl);
  const token = url.searchParams.get('token');
  if (!token) {
    throw new Error('Missing token query parameter in mock email URL');
  }
  return token;
}

function extractAuthCookies(res: { cookies: Array<{ name: string; value: string }> }) {
  const refreshCookie = res.cookies.find((c) => c.name === REFRESH_COOKIE_NAME);
  const csrfCookie = res.cookies.find((c) => c.name === CSRF_COOKIE_NAME);
  return {
    refreshToken: refreshCookie?.value,
    csrfCookieValue: csrfCookie?.value,
    cookieHeader: [
      refreshCookie ? `${REFRESH_COOKIE_NAME}=${refreshCookie.value}` : '',
      csrfCookie ? `${CSRF_COOKIE_NAME}=${csrfCookie.value}` : '',
    ]
      .filter(Boolean)
      .join('; '),
  };
}

describe('AuditTrail AI — Phase B2 Email + Password Auth & Session Lifecycle', () => {
  const runId = crypto.randomBytes(4).toString('hex');
  let localPool: Pool;
  let mockEmailProvider: MockEmailProvider;
  let app: FastifyInstance;
  let authConfig: AuthConfig;
  let tokenService: TokenService;

  const runInLocalTenantTx = async <T>(
    organizationId: string,
    callback: (client: PoolClient) => Promise<T>
  ): Promise<T> => {
    const client = await localPool.connect();
    try {
      await client.query('BEGIN;');
      await client.query("SELECT set_config('app.current_organization_id', $1, true);", [
        organizationId,
      ]);
      const result = await callback(client);
      await client.query('COMMIT;');
      return result;
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  };

  beforeAll(async () => {
    const guardedTarget = validateTestDatabaseUrl(process.env);
    localPool = new Pool({
      connectionString: guardedTarget.connectionString,
      max: 5,
      connectionTimeoutMillis: 5000,
    });
    mockEmailProvider = new MockEmailProvider();
    authConfig = createTestAuthConfig();
    tokenService = new TokenService({
      jwtSecret: TEST_JWT_SECRET,
      jwtIssuer: authConfig.jwtIssuer,
      jwtAudience: authConfig.jwtAudience,
      accessTokenTtlSeconds: authConfig.accessTokenTtlSeconds,
      refreshTokenTtlSeconds: authConfig.refreshTokenTtlSeconds,
    });

    app = buildServer({
      authConfigOverride: authConfig,
      emailProviderOverride: mockEmailProvider,
      poolOverride: localPool,
      runInTenantTxOverride: runInLocalTenantTx,
      environmentOverride: 'test',
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await localPool.end();
  });

  it('1-5: registers organization, prevents duplicates, stores Argon2id + SHA-256 hashes, verifies email, rejects invalid/expired/reused tokens', async () => {
    const email = `orgadmin-${runId}-1@example.com`;
    const password = 'StrongPassword!2026';
    const explicitSlug = `b2-medtech-${runId}-1`;

    mockEmailProvider.clear();

    // 1. Successful registration
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        organizationName: 'B2 MedTech Corp',
        organizationSlug: explicitSlug,
        email,
        password,
        fullName: 'Dr. Priya Nair',
        jobTitle: 'VP Quality',
      },
    });

    expect(regRes.statusCode).toBe(202);
    const regBody = JSON.parse(regRes.body);
    expect(regBody.status).toBe('VERIFICATION_REQUIRED');
    expect(regBody.organizationId).toBeUndefined();
    expect(regBody.userId).toBeUndefined();
    expect(regRes.body).not.toContain(password);

    const sent = mockEmailProvider.getSentMessages();
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('EMAIL_VERIFY');
    const verificationToken = extractTokenFromActionUrl(sent[0].actionUrl);
    expect(regRes.body).not.toContain(verificationToken);

    // 2. Duplicate email registration must not leak email existence and must not create duplicate org/user
    const dupEmailRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        organizationName: 'Duplicate Email Org',
        email: email.toUpperCase(),
        password: 'AnotherStrongPass!2026',
        fullName: 'Duplicate Tester',
      },
    });
    expect(dupEmailRes.statusCode).toBe(202);
    expect(JSON.parse(dupEmailRes.body)).toEqual(regBody);
    expect(mockEmailProvider.getSentMessages()).toHaveLength(1);

    // Duplicate explicit slug with new email must return 409
    const dupSlugRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        organizationName: 'Slug Collision Org',
        organizationSlug: explicitSlug,
        email: `other-${runId}-1b@example.com`,
        password: 'AnotherStrongPass!2026',
        fullName: 'Collision Tester',
      },
    });
    expect(dupSlugRes.statusCode).toBe(409);

    // 3. Verify Argon2id storage, least-privilege ORG_ADMIN role, SHA-256 token storage, and audit event
    const lookupRes = await localPool.query<{
      organization_id: string;
      user_id: string;
      email_verified_at: Date | null;
    }>('SELECT organization_id, user_id, email_verified_at FROM fn_auth_lookup_user_by_email($1);', [
      email,
    ]);
    expect(lookupRes.rows).toHaveLength(1);
    expect(lookupRes.rows[0].email_verified_at).toBeNull();
    const { organization_id: orgId, user_id: userId } = lookupRes.rows[0];

    await runInLocalTenantTx(orgId, async (client) => {
      const credRes = await client.query<{ password_hash: string; hash_algorithm: string }>(
        'SELECT password_hash, hash_algorithm FROM user_password_credentials WHERE organization_id = $1 AND user_id = $2;',
        [orgId, userId]
      );
      expect(credRes.rows[0].hash_algorithm).toBe('argon2id');
      expect(credRes.rows[0].password_hash.startsWith('$argon2id$')).toBe(true);
      expect(credRes.rows[0].password_hash).not.toContain(password);

      const userRow = await client.query<{ auth_primary_method: string }>(
        'SELECT auth_primary_method FROM users WHERE organization_id = $1 AND id = $2;',
        [orgId, userId]
      );
      expect(userRow.rows[0].auth_primary_method).toBe('EMAIL_PASSWORD');

      const roleRes = await client.query<{ code: string }>(
        `SELECT r.code FROM user_roles ur JOIN roles r ON ur.role_id = r.id
         WHERE ur.organization_id = $1 AND ur.user_id = $2;`,
        [orgId, userId]
      );
      expect(roleRes.rows.map((r) => r.code)).toEqual(['ORG_ADMIN']);

      const tokenRes = await client.query<{ token_hash: string }>(
        `SELECT token_hash FROM auth_action_tokens
         WHERE organization_id = $1 AND user_id = $2 AND token_type = 'EMAIL_VERIFY';`,
        [orgId, userId]
      );
      expect(tokenRes.rows[0].token_hash).toBe(
        crypto.createHash('sha256').update(verificationToken, 'utf8').digest('hex')
      );
      expect(tokenRes.rows[0].token_hash).not.toBe(verificationToken);
    });

    // 8 (pre-check): Unverified email login is rejected with generic 401
    const unverifiedLoginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    expect(unverifiedLoginRes.statusCode).toBe(401);
    expect(JSON.parse(unverifiedLoginRes.body).error).toBe('INVALID_CREDENTIALS');

    // 4. Email verification success
    const verifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: verificationToken },
    });
    expect(verifyRes.statusCode).toBe(200);
    expect(JSON.parse(verifyRes.body)).toEqual({ verified: true });

    // 5a. Reused verification token is rejected
    const reuseVerifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: verificationToken },
    });
    expect(reuseVerifyRes.statusCode).toBe(400);

    // 5b. Invalid token is rejected
    const invalidVerifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: 'invalid-nonexistent-verification-token-123456' },
    });
    expect(invalidVerifyRes.statusCode).toBe(400);

    // 5c. Expired verification token (via resend + backdated expires_at) is rejected
    const unverifiedEmail2 = `expired-${runId}@example.com`;
    mockEmailProvider.clear();
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        organizationName: 'Expired Verify Org',
        email: unverifiedEmail2,
        password,
        fullName: 'Expired Tester',
      },
    });
    const expToken = extractTokenFromActionUrl(mockEmailProvider.getSentMessages()[0].actionUrl);
    const expLookup = await localPool.query<{ organization_id: string; user_id: string }>(
      'SELECT organization_id, user_id FROM fn_auth_lookup_user_by_email($1);',
      [unverifiedEmail2]
    );
    await runInLocalTenantTx(expLookup.rows[0].organization_id, async (client) => {
      await client.query(
        `UPDATE auth_action_tokens
         SET expires_at = CURRENT_TIMESTAMP - INTERVAL '5 minutes'
         WHERE organization_id = $1 AND user_id = $2;`,
        [expLookup.rows[0].organization_id, expLookup.rows[0].user_id]
      );
    });
    const expVerifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: expToken },
    });
    expect(expVerifyRes.statusCode).toBe(400);

    // Resend verification allows recovery for unverified user
    mockEmailProvider.clear();
    const resendRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/resend-verification',
      payload: { email: unverifiedEmail2 },
    });
    expect(resendRes.statusCode).toBe(202);
    const freshToken = extractTokenFromActionUrl(mockEmailProvider.getSentMessages()[0].actionUrl);
    const freshVerifyRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: freshToken },
    });
    expect(freshVerifyRes.statusCode).toBe(200);
  });

  it('6-10: handles login, generic wrong-password failures, inactive tenant/user rejections, and account lockout', async () => {
    const email = `lockout-${runId}@example.com`;
    const password = 'CorrectPass!2026';

    mockEmailProvider.clear();
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        organizationName: 'Lockout Test Org',
        email,
        password,
        fullName: 'Lockout Tester',
      },
    });
    const verifyToken = extractTokenFromActionUrl(mockEmailProvider.getSentMessages()[0].actionUrl);
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: verifyToken },
    });

    // 6. Successful login sets HttpOnly refresh cookie & returns short-lived Access JWT
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { origin: 'https://audittrail-ui.vercel.app' },
      payload: { email: `  ${email.toUpperCase()}  `, password },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.headers['access-control-allow-origin']).toBe('https://audittrail-ui.vercel.app');
    expect(loginRes.headers['access-control-allow-credentials']).toBe('true');

    const loginBody = JSON.parse(loginRes.body);
    expect(loginBody.tokenType).toBe('Bearer');
    expect(typeof loginBody.accessToken).toBe('string');
    expect(typeof loginBody.csrfToken).toBe('string');
    expect(loginBody.refreshToken).toBeUndefined();
    expect(loginBody.passwordHash).toBeUndefined();

    const verifiedJwt = await tokenService.verifyAccessToken(loginBody.accessToken);
    expect(verifiedJwt.authMethod).toBe('EMAIL_PASSWORD');

    const refreshCookie = loginRes.cookies.find((c) => c.name === REFRESH_COOKIE_NAME);
    expect(refreshCookie).toBeDefined();
    expect(refreshCookie?.httpOnly).toBe(true);

    // 7. Incorrect password returns identical generic 401 as nonexistent account
    const nonexistentRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: `nobody-${runId}@example.com`, password },
    });
    const wrongPassRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'WrongPassword!1' },
    });
    expect(nonexistentRes.statusCode).toBe(401);
    expect(wrongPassRes.statusCode).toBe(401);
    expect(JSON.parse(wrongPassRes.body)).toEqual(JSON.parse(nonexistentRes.body));

    // 9. Inactive user & inactive org rejection
    const orgId: string = loginBody.organization.id;
    const userId: string = loginBody.user.id;

    await runInLocalTenantTx(orgId, async (client) => {
      await client.query('UPDATE users SET is_active = FALSE WHERE organization_id = $1 AND id = $2;', [
        orgId,
        userId,
      ]);
    });
    const inactiveUserRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    expect(inactiveUserRes.statusCode).toBe(401);
    expect(JSON.parse(inactiveUserRes.body)).toEqual(JSON.parse(nonexistentRes.body));

    await runInLocalTenantTx(orgId, async (client) => {
      await client.query('UPDATE users SET is_active = TRUE WHERE organization_id = $1 AND id = $2;', [
        orgId,
        userId,
      ]);
      await client.query('UPDATE organizations SET is_active = FALSE WHERE id = $1;', [orgId]);
    });
    const inactiveOrgRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    expect(inactiveOrgRes.statusCode).toBe(401);

    await runInLocalTenantTx(orgId, async (client) => {
      await client.query('UPDATE organizations SET is_active = TRUE WHERE id = $1;', [orgId]);
    });

    // 10. Account lockout after 5 total failed attempts (1 already recorded above + 4 more)
    for (let i = 0; i < 4; i++) {
      const failRes = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email, password: `WrongPassAttempt-${i}` },
      });
      expect(failRes.statusCode).toBe(401);
    }

    // Even the REAL password must now fail while locked out, with generic error
    const lockedAttemptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    expect(lockedAttemptRes.statusCode).toBe(401);
    expect(JSON.parse(lockedAttemptRes.body)).toEqual(JSON.parse(nonexistentRes.body));

    await runInLocalTenantTx(orgId, async (client) => {
      const lockRow = await client.query<{ failed_attempts: number; locked_until: Date | null }>(
        'SELECT failed_attempts, locked_until FROM user_password_credentials WHERE organization_id = $1 AND user_id = $2;',
        [orgId, userId]
      );
      expect(lockRow.rows[0].failed_attempts).toBeGreaterThanOrEqual(5);
      expect(lockRow.rows[0].locked_until).not.toBeNull();
    });
  });

  it('11-15: rotates refresh tokens atomically, detects reuse to revoke family, and enforces tenant-scoped logout/logout-all', async () => {
    const emailA = `sessionA-${runId}@example.com`;
    const emailB = `sessionB-${runId}@example.com`;
    const password = 'SessionPass!2026';

    mockEmailProvider.clear();
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { organizationName: 'Session Org A', email: emailA, password, fullName: 'User A' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: extractTokenFromActionUrl(mockEmailProvider.getSentMessages()[0].actionUrl) },
    });

    mockEmailProvider.clear();
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { organizationName: 'Session Org B', email: emailB, password, fullName: 'User B' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: extractTokenFromActionUrl(mockEmailProvider.getSentMessages()[0].actionUrl) },
    });

    const loginA1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: emailA, password },
    });
    const bodyA1 = JSON.parse(loginA1.body);
    const cookiesA1 = extractAuthCookies(loginA1);

    // CSRF rejection if header missing or invalid on cookie refresh
    const missingCsrfRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: cookiesA1.cookieHeader },
    });
    expect(missingCsrfRes.statusCode).toBe(403);
    expect(JSON.parse(missingCsrfRes.body).error).toBe('CSRF_INVALID');

    // 11. Successful refresh rotation
    const refresh1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        cookie: cookiesA1.cookieHeader,
        'x-csrf-token': bodyA1.csrfToken,
      },
    });
    expect(refresh1.statusCode).toBe(200);
    const refresh1Body = JSON.parse(refresh1.body);
    const cookiesA2 = extractAuthCookies(refresh1);
    expect(cookiesA2.refreshToken).not.toBe(cookiesA1.refreshToken);

    // 12. Replay of rotated old token A1 detects reuse and revokes entire session family
    const reuseAttempt = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        cookie: cookiesA1.cookieHeader,
        'x-csrf-token': bodyA1.csrfToken,
      },
    });
    expect(reuseAttempt.statusCode).toBe(401);

    // 13. Newer descendant token A2 must now be revoked because its family was invalidated!
    const descendantAttempt = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        cookie: cookiesA2.cookieHeader,
        'x-csrf-token': refresh1Body.csrfToken,
      },
    });
    expect(descendantAttempt.statusCode).toBe(401);

    // Concurrent refresh race test: two simultaneous requests with same valid token create at most 1 successor (never 2!)
    const loginRace = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: emailA, password },
    });
    const raceBody = JSON.parse(loginRace.body);
    const raceCookies = extractAuthCookies(loginRace);
    const [r1, r2] = await Promise.all([
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        headers: { cookie: raceCookies.cookieHeader, 'x-csrf-token': raceBody.csrfToken },
      }),
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        headers: { cookie: raceCookies.cookieHeader, 'x-csrf-token': raceBody.csrfToken },
      }),
    ]);
    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([200, 401]);

    // 14. Idempotent logout
    const loginLogout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: emailA, password },
    });
    const logoutCookies = extractAuthCookies(loginLogout);
    const logoutBody = JSON.parse(loginLogout.body);

    const logoutRes1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: logoutCookies.cookieHeader, 'x-csrf-token': logoutBody.csrfToken },
    });
    expect(logoutRes1.statusCode).toBe(200);
    expect(JSON.parse(logoutRes1.body)).toEqual({ loggedOut: true });

    const logoutRes2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
    });
    expect(logoutRes2.statusCode).toBe(200);

    // Refreshing logged-out cookie is rejected
    const afterLogoutRefresh = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: logoutCookies.cookieHeader, 'x-csrf-token': logoutBody.csrfToken },
    });
    expect(afterLogoutRefresh.statusCode).toBe(401);

    // 15 & 20. Logout-all for User A revokes all User A sessions but NEVER touches User B sessions
    const loginA_s1 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: emailA, password },
    });
    const loginA_s2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: emailA, password },
    });
    const loginB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: emailB, password },
    });

    const tokenA = JSON.parse(loginA_s1.body).accessToken;
    const cookiesA_s2 = extractAuthCookies(loginA_s2);
    const bodyA_s2 = JSON.parse(loginA_s2.body);
    const cookiesB = extractAuthCookies(loginB);
    const bodyB = JSON.parse(loginB.body);

    const logoutAllRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout-all',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(logoutAllRes.statusCode).toBe(200);
    expect(JSON.parse(logoutAllRes.body).loggedOutAll).toBe(true);
    expect(JSON.parse(logoutAllRes.body).revokedCount).toBeGreaterThanOrEqual(2);

    const revokedA_s2 = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: cookiesA_s2.cookieHeader, 'x-csrf-token': bodyA_s2.csrfToken },
    });
    expect(revokedA_s2.statusCode).toBe(401);

    // Tenant B session remains active and rotatable!
    const validRefreshB = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: cookiesB.cookieHeader, 'x-csrf-token': bodyB.csrfToken },
    });
    expect(validRefreshB.statusCode).toBe(200);
  });

  it('16-20 & 22: executes forgot/reset password, prevents replay, revokes prior sessions, enforces RLS isolation, and leaks zero secrets', async () => {
    const email = `reset-${runId}@example.com`;
    const oldPass = 'InitialPass!2026';
    const newPass = 'UpdatedPass!2026';

    mockEmailProvider.clear();
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { organizationName: 'Reset Flow Org', email, password: oldPass, fullName: 'Reset User' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/verify-email',
      payload: { token: extractTokenFromActionUrl(mockEmailProvider.getSentMessages()[0].actionUrl) },
    });

    const activeLoginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: oldPass },
    });
    const activeCookies = extractAuthCookies(activeLoginRes);
    const activeLoginBody = JSON.parse(activeLoginRes.body);
    const orgId: string = activeLoginBody.organization.id;

    // 16. Forgot password returns identical generic 202 for nonexistent & existing accounts
    mockEmailProvider.clear();
    const forgotMissingRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email: `missing-reset-${runId}@example.com` },
    });
    const forgotValidRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/forgot-password',
      payload: { email },
    });

    expect(forgotMissingRes.statusCode).toBe(202);
    expect(forgotValidRes.statusCode).toBe(202);
    expect(JSON.parse(forgotValidRes.body)).toEqual(JSON.parse(forgotMissingRes.body));

    const resetMsgs = mockEmailProvider.getSentMessages();
    expect(resetMsgs).toHaveLength(1);
    expect(resetMsgs[0].type).toBe('PASSWORD_RESET');
    const resetToken = extractTokenFromActionUrl(resetMsgs[0].actionUrl);
    expect(forgotValidRes.body).not.toContain(resetToken);

    // 17. Reset password succeeds
    const resetRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { token: resetToken, newPassword: newPass },
    });
    expect(resetRes.statusCode).toBe(200);
    expect(JSON.parse(resetRes.body)).toEqual({ passwordReset: true });
    expect(resetRes.body).not.toContain(newPass);
    expect(resetRes.body).not.toContain(resetToken);

    // 18. Replay of reset token fails
    const replayResetRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/reset-password',
      payload: { token: resetToken, newPassword: 'AnotherNewPass!2026' },
    });
    expect(replayResetRes.statusCode).toBe(400);

    // 19. Pre-existing refresh session is revoked after password reset
    const staleRefreshAfterReset = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: activeCookies.cookieHeader, 'x-csrf-token': activeLoginBody.csrfToken },
    });
    expect(staleRefreshAfterReset.statusCode).toBe(401);

    // Old password rejected, new password succeeds
    const oldLoginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: oldPass },
    });
    expect(oldLoginRes.statusCode).toBe(401);

    const newLoginRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: newPass },
    });
    expect(newLoginRes.statusCode).toBe(200);

    // 20. Cross-tenant RLS isolation: querying seed org context returns 0 rows of this new tenant
    const seedOrgId = 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d';
    await runInLocalTenantTx(seedOrgId, async (client) => {
      const crossCreds = await client.query(
        'SELECT id FROM user_password_credentials WHERE organization_id = $1;',
        [orgId]
      );
      const crossSessions = await client.query(
        'SELECT id FROM refresh_sessions WHERE organization_id = $1;',
        [orgId]
      );
      expect(crossCreds.rows).toHaveLength(0);
      expect(crossSessions.rows).toHaveLength(0);
    });
  });

  it('21 & 23: enforces strict rate limiting with HTTP 429 and preserves existing Forge FIT authentication', async () => {
    const strictCfg = createTestAuthConfig({
      rateLimits: {
        windowMs: 60000,
        registerMax: 2,
        loginMax: 2,
        verifyEmailMax: 2,
        refreshMax: 2,
        forgotPasswordMax: 2,
        resetPasswordMax: 2,
        logoutMax: 2,
      },
    });
    const rlApp = buildServer({
      authConfigOverride: strictCfg,
      emailProviderOverride: new MockEmailProvider(),
      poolOverride: localPool,
      runInTenantTxOverride: runInLocalTenantTx,
      environmentOverride: 'test',
    });
    await rlApp.ready();

    try {
      for (let i = 0; i < 2; i++) {
        const res = await rlApp.inject({
          method: 'POST',
          url: '/api/v1/auth/forgot-password',
          payload: { email: `rl-${runId}-${i}@example.com` },
        });
        expect(res.statusCode).toBe(202);
      }

      const throttledRes = await rlApp.inject({
        method: 'POST',
        url: '/api/v1/auth/forgot-password',
        payload: { email: `rl-${runId}-over@example.com` },
      });
      expect(throttledRes.statusCode).toBe(429);
      expect(JSON.parse(throttledRes.body).error).toBe('RATE_LIMITED');

      // Health endpoint must remain unthrottled by auth rate limiter
      const healthRes = await rlApp.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);

      // 23. Existing Forge FIT enforcement still rejects missing or forged FIT JWT on protected routes
      const missingFitRes = await rlApp.inject({ method: 'GET', url: '/api/v1/incidents' });
      expect(missingFitRes.statusCode).toBe(401);
      expect(JSON.parse(missingFitRes.body).error).toBe('UNAUTHORIZED');

      const { privateKey } = await generateKeyPair('RS256');
      const rogueFitToken = await new SignJWT({
        app: { id: config.forgeAppId },
        installation: { id: 'inst-b2-regression' },
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
        .setIssuer('https://invalid-issuer.example.com')
        .setAudience(config.forgeAppAri)
        .setExpirationTime('5m')
        .sign(privateKey);

      const badFitRes = await rlApp.inject({
        method: 'GET',
        url: '/api/v1/incidents',
        headers: { authorization: `Bearer ${rogueFitToken}` },
      });
      expect(badFitRes.statusCode).toBe(401);
      expect(JSON.parse(badFitRes.body).error).toBe('INVALID_FORGE_INVOCATION_TOKEN');
    } finally {
      await rlApp.close();
    }
  });

  it('hardening matrix: concurrent verify-email, expired/revoked refresh, revoked JWT logout-all, CORS preflight, Referer rejection, production cookies, and post-commit email failure', async () => {
    const email = `hardening-${runId}@example.com`;
    const password = 'HardeningPass!2026';

    // Concurrent verify-email: two parallel attempts with same token allow only 1 success
    mockEmailProvider.clear();
    await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { organizationName: 'Hardening Org', email, password, fullName: 'Hardening User' },
    });
    const verifyTok = extractTokenFromActionUrl(mockEmailProvider.getSentMessages()[0].actionUrl);
    const [v1, v2] = await Promise.all([
      app.inject({ method: 'POST', url: '/api/v1/auth/verify-email', payload: { token: verifyTok } }),
      app.inject({ method: 'POST', url: '/api/v1/auth/verify-email', payload: { token: verifyTok } }),
    ]);
    expect([v1.statusCode, v2.statusCode].sort()).toEqual([200, 400]);

    // Direct expired refresh session rejection
    const loginExp = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    const expBody = JSON.parse(loginExp.body);
    const expCookies = extractAuthCookies(loginExp);
    const orgId: string = expBody.organization.id;
    const expClaims = await tokenService.verifyAccessToken(expBody.accessToken);

    await runInLocalTenantTx(orgId, async (client) => {
      await client.query(
        `UPDATE refresh_sessions SET expires_at = CURRENT_TIMESTAMP - INTERVAL '1 minute'
         WHERE organization_id = $1 AND id = $2;`,
        [orgId, expClaims.sid]
      );
    });
    const expRefreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: expCookies.cookieHeader, 'x-csrf-token': expBody.csrfToken },
    });
    expect(expRefreshRes.statusCode).toBe(401);

    // Direct revoked refresh session rejection & revoked session Access JWT blocked on logout-all
    const loginRev = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password },
    });
    const revBody = JSON.parse(loginRev.body);
    const revCookies = extractAuthCookies(loginRev);
    const revClaims = await tokenService.verifyAccessToken(revBody.accessToken);

    await runInLocalTenantTx(orgId, async (client) => {
      await client.query(
        `UPDATE refresh_sessions SET revoked_at = CURRENT_TIMESTAMP, revoke_reason = 'ADMIN_REVOKED'
         WHERE organization_id = $1 AND id = $2;`,
        [orgId, revClaims.sid]
      );
    });
    const revRefreshRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: { cookie: revCookies.cookieHeader, 'x-csrf-token': revBody.csrfToken },
    });
    expect(revRefreshRes.statusCode).toBe(401);

    const revokedLogoutAllRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout-all',
      headers: { authorization: `Bearer ${revBody.accessToken}` },
    });
    expect(revokedLogoutAllRes.statusCode).toBe(401);

    // CORS preflight allowlist vs untrusted origin rejection & Referer check
    const allowedPreflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/auth/login',
      headers: {
        origin: 'https://audittrail-ui.vercel.app',
        'access-control-request-method': 'POST',
      },
    });
    expect(allowedPreflight.statusCode).toBe(204);
    expect(allowedPreflight.headers['access-control-allow-origin']).toBe(
      'https://audittrail-ui.vercel.app'
    );
    expect(allowedPreflight.headers['access-control-allow-credentials']).toBe('true');

    const blockedPreflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/v1/auth/login',
      headers: {
        origin: 'https://evil-phishing.example.com',
        'access-control-request-method': 'POST',
      },
    });
    expect(blockedPreflight.statusCode).toBe(403);

    const badRefererRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      headers: {
        referer: 'https://evil-phishing.example.com/attack',
        cookie: revCookies.cookieHeader,
        'x-csrf-token': revBody.csrfToken,
      },
    });
    expect(badRefererRes.statusCode).toBe(403);

    // Production cookie flags: HttpOnly, Secure, SameSite=None, Path=/api/v1/auth on set & clear
    const prodRedisCounters = new Map<string, number>();
    const prodApp = buildServer({
      authConfigOverride: authConfig,
      emailProviderOverride: mockEmailProvider,
      poolOverride: localPool,
      runInTenantTxOverride: runInLocalTenantTx,
      environmentOverride: 'production',
      rateLimitRedisClient: {
        eval: async (_script, _numKeys, key) => {
          const next = (prodRedisCounters.get(String(key)) ?? 0) + 1;
          prodRedisCounters.set(String(key), next);
          return [next, 60000];
        },
      },
    });
    await prodApp.ready();
    try {
      const prodLogin = await prodApp.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { origin: 'https://audittrail-ui.vercel.app' },
        payload: { email, password },
      });
      expect(prodLogin.statusCode).toBe(200);
      const prodRefreshCookie = prodLogin.cookies.find((c) => c.name === REFRESH_COOKIE_NAME);
      const prodCsrfCookie = prodLogin.cookies.find((c) => c.name === CSRF_COOKIE_NAME);
      expect(prodRefreshCookie?.httpOnly).toBe(true);
      expect(prodRefreshCookie?.secure).toBe(true);
      expect(prodRefreshCookie?.sameSite).toBe('None');
      expect(prodRefreshCookie?.path).toBe('/api/v1/auth');
      expect(prodCsrfCookie?.secure).toBe(true);
      expect(prodCsrfCookie?.sameSite).toBe('None');
      expect(prodCsrfCookie?.path).toBe('/api/v1/auth');

      const prodCookies = extractAuthCookies(prodLogin);
      const prodBody = JSON.parse(prodLogin.body);
      const prodLogout = await prodApp.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: {
          origin: 'https://audittrail-ui.vercel.app',
          cookie: prodCookies.cookieHeader,
          'x-csrf-token': prodBody.csrfToken,
        },
      });
      expect(prodLogout.statusCode).toBe(200);
      const clearedRefresh = prodLogout.cookies.find((c) => c.name === REFRESH_COOKIE_NAME);
      expect(clearedRefresh?.value).toBe('');
      expect(clearedRefresh?.path).toBe('/api/v1/auth');
      expect(clearedRefresh?.secure).toBe(true);
      expect(clearedRefresh?.sameSite).toBe('None');
    } finally {
      await prodApp.close();
    }

    // Post-commit email delivery failure must NOT claim 202 delivery succeeded; resend recovers cleanly
    let failEmail = true;
    const flakyProvider = {
      providerName: 'mock' as const,
      async sendVerificationEmail(msg: {
        to: string;
        recipientName?: string;
        verificationUrl: string;
        expiresInMinutes: number;
        correlationId?: string;
      }) {
        if (failEmail) {
          throw new Error('Simulated transient provider outage');
        }
        return mockEmailProvider.sendVerificationEmail(msg);
      },
      async sendPasswordResetEmail(msg: {
        to: string;
        recipientName?: string;
        resetUrl: string;
        expiresInMinutes: number;
        correlationId?: string;
      }) {
        return mockEmailProvider.sendPasswordResetEmail(msg);
      },
      async sendPasswordResetNotificationEmail(msg: {
        to: string;
        recipientName?: string;
        occurredAt: string;
        correlationId?: string;
      }) {
        return mockEmailProvider.sendPasswordResetNotificationEmail(msg);
      },
    };
    const outboxGapApp = buildServer({
      authConfigOverride: authConfig,
      emailProviderOverride: flakyProvider,
      poolOverride: localPool,
      runInTenantTxOverride: runInLocalTenantTx,
      environmentOverride: 'test',
    });
    await outboxGapApp.ready();
    try {
      const flakyEmail = `flaky-${runId}@example.com`;
      const regFailRes = await outboxGapApp.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        payload: { organizationName: 'Flaky Mail Org', email: flakyEmail, password, fullName: 'Flaky User' },
      });
      expect(regFailRes.statusCode).toBe(503);
      expect(JSON.parse(regFailRes.body).error).toBe('EMAIL_DELIVERY_FAILED');

      failEmail = false;
      mockEmailProvider.clear();
      const recoverRes = await outboxGapApp.inject({
        method: 'POST',
        url: '/api/v1/auth/resend-verification',
        payload: { email: flakyEmail },
      });
      expect(recoverRes.statusCode).toBe(202);
      const recoveryTok = extractTokenFromActionUrl(mockEmailProvider.getSentMessages()[0].actionUrl);
      const recoverVerify = await outboxGapApp.inject({
        method: 'POST',
        url: '/api/v1/auth/verify-email',
        payload: { token: recoveryTok },
      });
      expect(recoverVerify.statusCode).toBe(200);
    } finally {
      await outboxGapApp.close();
    }
  });
});

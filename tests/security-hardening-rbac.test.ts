import crypto from 'crypto';
import { FastifyReply, FastifyRequest } from 'fastify';
import { Pool, PoolClient } from 'pg';
import {
  AuthContext,
  AuthContextService,
  TokenService,
  buildAuthConfigFromEnv,
} from '../src/auth';
import { createUnifiedApiAuth, requireAnyPermission, requirePermission } from '../src/middleware/auth-rbac';
import { buildServer } from '../src/server';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const JWT_SECRET = 'unit-test-jwt-secret-minimum-32-characters-long!!';

function createMockReply() {
  const state: { statusCode: number; body: unknown } = { statusCode: 200, body: undefined };
  const reply = {
    sent: false,
    status(code: number) {
      state.statusCode = code;
      return reply;
    },
    send(payload: unknown) {
      state.body = payload;
      (reply as { sent: boolean }).sent = true;
      return reply;
    },
  } as unknown as FastifyReply;
  return { reply, state };
}

describe('Security Hardening — Unified Auth, RBAC, Headers & Server Controls', () => {
  it('enforces default-deny RBAC and rejects tenant roles claiming SYSTEM permissions', async () => {
    const authCtx: AuthContext = {
      actorId: USER_ID,
      organizationId: ORG_ID,
      roles: ['QUALITY_ENGINEER'],
      permissions: ['incident:read', 'PLATFORM_SYSTEM_AUDIT'],
      authMethod: 'EMAIL_PASSWORD',
      authenticatedAt: new Date(),
    };

    const req = {
      tenantOrganizationId: ORG_ID,
      authContext: authCtx,
      correlationId: 'corr-rbac-1',
      url: '/api/v1/capas/123/close',
      log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    } as unknown as FastifyRequest;

    // Missing capa:close -> 403
    const { reply: r1, state: s1 } = createMockReply();
    await requirePermission('capa:close')(req, r1);
    expect(s1.statusCode).toBe(403);
    expect((s1.body as { error: string }).error).toBe('INSUFFICIENT_PERMISSIONS');

    // Tenant user without PLATFORM_OPERATOR role cannot satisfy SYSTEM permission -> 403
    const { reply: r2, state: s2 } = createMockReply();
    await requireAnyPermission('PLATFORM_SYSTEM_AUDIT')(req, r2);
    expect(s2.statusCode).toBe(403);

    // Granted tenant permission -> passes without sending error
    const { reply: r3, state: s3 } = createMockReply();
    await requirePermission('incident:read')(req, r3);
    expect(s3.statusCode).toBe(200);
    expect(s3.body).toBeUndefined();
  });

  it('verifies standalone HS256 JWT against active refresh_sessions and rejects revoked sessions', async () => {
    const authConfig = buildAuthConfigFromEnv({
      AUTH_STANDALONE_ENABLED: 'true',
      AUTH_JWT_SECRET: JWT_SECRET,
      AUTH_JWT_ISSUER: 'audittrail-ai',
      AUTH_JWT_AUDIENCE: 'audittrail-ai-api',
    });

    const tokenService = new TokenService({
      jwtSecret: JWT_SECRET,
      jwtIssuer: 'audittrail-ai',
      jwtAudience: 'audittrail-ai-api',
      accessTokenTtlSeconds: 900,
      refreshTokenTtlSeconds: 604800,
    });

    const issued = await tokenService.signAccessToken({
      actorId: USER_ID,
      organizationId: ORG_ID,
      authMethod: 'EMAIL_PASSWORD',
      sessionId: SESSION_ID,
    });

    let sessionActive = true;
    const mockClient = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM organizations')) {
          return { rows: [{ id: ORG_ID, is_active: true }] };
        }
        if (sql.includes('FROM users')) {
          return { rows: [{ id: USER_ID, is_active: true, atlassian_account_id: null }] };
        }
        if (sql.includes('FROM refresh_sessions')) {
          return { rows: sessionActive ? [{ id: SESSION_ID }] : [] };
        }
        if (sql.includes('FROM user_roles ur\n         JOIN roles')) {
          return { rows: [{ code: 'QUALITY_DIRECTOR' }] };
        }
        if (sql.includes('FROM user_roles ur\n         JOIN role_permissions')) {
          return { rows: [{ code: 'incident:read' }, { code: 'organization:read' }] };
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    const authContextService = new AuthContextService(
      {} as Pool,
      async (_orgId, cb) => cb(mockClient)
    );

    const unifiedAuth = createUnifiedApiAuth({
      authConfig,
      authContextService,
      environment: 'production',
      allowInsecureDevHeaderBypass: false,
    });

    // Active session succeeds
    const reqOk = {
      headers: { authorization: `Bearer ${issued.token}` },
      correlationId: 'corr-jwt-ok',
      log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    } as unknown as FastifyRequest;
    const { reply: rOk, state: sOk } = createMockReply();
    await unifiedAuth(reqOk, rOk);
    expect(sOk.statusCode).toBe(200);
    expect(reqOk.authContext?.actorId).toBe(USER_ID);
    expect(reqOk.authContext?.permissions).toContain('incident:read');

    // Revoked session is immediately rejected with 401
    sessionActive = false;
    const reqRevoked = {
      headers: { authorization: `Bearer ${issued.token}` },
      correlationId: 'corr-jwt-revoked',
      log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
    } as unknown as FastifyRequest;
    const { reply: rRev, state: sRev } = createMockReply();
    await unifiedAuth(reqRevoked, rRev);
    expect(sRev.statusCode).toBe(401);
    expect((sRev.body as { error: string }).error).toBe('INVALID_TOKEN');
  });

  it('enforces security headers, correlation-ID validation, sourcemap removal, and 401 on /api/v1/health/database', async () => {
    const app = buildServer({
      environmentOverride: 'production',
      rateLimitRedisClient: {
        eval: async () => [1, 60000],
      },
    });
    app.get('/test-boom-500', async () => {
      const err = new Error('SENSITIVE_DB_PASSWORD_LEAK_XYZ');
      err.name = 'PostgresInternalLeakError';
      throw err;
    });
    await app.ready();

    try {
      // Malicious CRLF correlation ID is replaced cleanly
      const healthRes = await app.inject({
        method: 'GET',
        url: '/health',
        headers: { 'x-correlation-id': 'bad\r\ninjection-header' },
      });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
      expect(healthRes.headers['referrer-policy']).toBe('no-referrer');
      expect(healthRes.headers['strict-transport-security']).toContain('max-age=31536000');

      // /api/v1/health/database is now protected
      const dbHealthUnauth = await app.inject({
        method: 'GET',
        url: '/api/v1/health/database',
      });
      expect(dbHealthUnauth.statusCode).toBe(401);
      expect(dbHealthUnauth.headers['cache-control']).toBe('no-store');

      // Source maps are never served
      const mapRes = await app.inject({ method: 'GET', url: '/bundle.js.map' });
      expect(mapRes.statusCode).toBe(404);

      // 5xx error names and messages are masked in production
      const boomRes = await app.inject({ method: 'GET', url: '/test-boom-500' });
      expect(boomRes.statusCode).toBe(500);
      const boomBody = JSON.parse(boomRes.body);
      expect(boomBody.error).toBe('INTERNAL_SERVER_ERROR');
      expect(boomBody.message).toBe('An unexpected internal error occurred');
      expect(boomRes.body).not.toContain('SENSITIVE_DB_PASSWORD_LEAK_XYZ');
      expect(boomRes.body).not.toContain('PostgresInternalLeakError');
    } finally {
      await app.close();
    }
  });
});

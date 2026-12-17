import crypto from 'crypto';
import Fastify from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { TokenService } from '../src/auth';
import { buildAuthConfigFromEnv } from '../src/auth/auth-config';
import { AppConfig, config as baseConfig, validateProductionDeploymentConfig } from '../src/config';
import {
  RedisRateLimitClient,
  createInMemoryRateLimitStore,
  createTenantActorRateLimitHook,
  getAuthenticatedRateLimitRule,
  resolveStableRoutePattern,
  validateDistributedRateLimitConfig,
} from '../src/middleware/redis-rate-limit';
import { buildServer, initializeServerWithConfig } from '../src/server';
import { createTestFitAuth, type TestFitAuthHarness } from './helpers/fit-test-auth';

function createFakeRedisClient(options: { failOnPrefix?: string } = {}): {
  client: RedisRateLimitClient;
  counts: Map<string, number>;
  keys: string[];
} {
  const counts = new Map<string, number>();
  const keys: string[] = [];

  const client: RedisRateLimitClient = {
    eval: async (_script: string, _numKeys: number, ...args: (string | number)[]) => {
      const key = String(args[0]);
      const ttlMs = Number(args[1] ?? 60_000);
      keys.push(key);
      if (options.failOnPrefix && key.includes(options.failOnPrefix)) {
        throw new Error('ECONNREFUSED redis.internal:6380');
      }
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return [next, ttlMs];
    },
  };

  return { client, counts, keys };
}

function createAuthMockPool(orgsAndActors: Record<string, { orgId: string; actorId: string }>) {
  const poolQueries: string[] = [];
  const client = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      poolQueries.push(sql);
      if (sql.includes('fn_auth_lookup_organization_by_atlassian')) {
        const inst = String(params[0] ?? '');
        const match = Object.values(orgsAndActors).find((_, idx) => inst === `inst-${idx + 1}` || inst === orgsAndActors[inst]?.orgId);
        const orgId = orgsAndActors[inst]?.orgId ?? match?.orgId;
        return orgId ? { rows: [{ organization_id: orgId, is_active: true }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM organizations')) {
        const orgId = String(params[0] ?? '');
        const entry = Object.values(orgsAndActors).find((v) => v.orgId === orgId);
        return entry ? { rows: [{ id: entry.orgId, is_active: true }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM users')) {
        const orgId = String(params[0] ?? '');
        const userId = String(params[1] ?? '');
        const entry = Object.values(orgsAndActors).find((v) => v.orgId === orgId && v.actorId === userId);
        return entry
          ? { rows: [{ id: entry.actorId, is_active: true, atlassian_account_id: null }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM refresh_sessions')) {
        return { rows: [{ id: params[1] }], rowCount: 1 };
      }
      if (sql.includes('FROM user_roles ur') && sql.includes('JOIN roles r')) {
        return { rows: [{ code: 'ADMIN' }], rowCount: 1 };
      }
      if (sql.includes('FROM user_roles ur') && sql.includes('JOIN permissions p')) {
        return {
          rows: [
            { code: 'incident:read' },
            { code: 'ai:analyze' },
            { code: 'analytics:generate' },
            { code: 'audit:read' },
            { code: 'evidence:read' },
          ],
          rowCount: 5,
        };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  } as unknown as PoolClient;

  const pool = {
    connect: jest.fn(async () => client),
    query: jest.fn(async () => ({ rows: [{ ok: 1 }], rowCount: 1 })),
  } as unknown as Pool;

  return { pool, poolQueries };
}

async function signHs256AccessToken(
  secret: string,
  orgId: string,
  actorId: string,
  sid = crypto.randomUUID()
): Promise<string> {
  const tokenService = new TokenService({
    jwtSecret: secret,
    jwtIssuer: 'audittrail-ai',
    jwtAudience: 'audittrail-ai-api',
    accessTokenTtlSeconds: 600,
    refreshTokenTtlSeconds: 3600,
  });
  const issued = await tokenService.signAccessToken({
    actorId,
    organizationId: orgId,
    authMethod: 'EMAIL_PASSWORD',
    sessionId: sid,
  });
  return issued.token;
}

describe('Two-Stage Rate Limiting (Stage 1 IP onRequest + Stage 2 Tenant/Actor preHandler)', () => {
  const jwtSecret = 'test-hs256-secret-key-at-least-32-chars-long!';
  const orgA = '11111111-1111-4111-8111-111111111111';
  const orgB = '22222222-2222-4222-8222-222222222222';
  const actorA1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
  const actorA2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
  const actorA3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';
  const actorA4 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4';
  const actorB1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';

  let fitAuth: TestFitAuthHarness;

  beforeAll(async () => {
    fitAuth = await createTestFitAuth();
  });

  function buildTestApp(redisClient: RedisRateLimitClient, pool: Pool) {
    const baseAuth = buildAuthConfigFromEnv();
    return buildServer({
      environmentOverride: 'test',
      allowInsecureDevHeaderBypassOverride: false,
      rateLimitRedisClient: redisClient,
      poolOverride: pool,
      runInTenantTxOverride: async (_orgId, cb) => {
        const c = await pool.connect();
        try {
          return await cb(c);
        } finally {
          c.release();
        }
      },
      fitJwksOverride: fitAuth.fitJwksOverride,
      authConfigOverride: {
        ...baseAuth,
        standaloneAuthEnabled: true,
        jwtSecret,
        jwtIssuer: 'audittrail-ai',
        jwtAudience: 'audittrail-ai-api',
      },
    });
  }

  it('1-3. increments Stage 1 IP counter on invalid JWT, returns 429 after 120, and runs before auth/DB lookup', async () => {
    const { client, keys } = createFakeRedisClient();
    const { pool } = createAuthMockPool({});
    const app = buildTestApp(client, pool);
    await app.ready();

    try {
      for (let i = 1; i <= 120; i++) {
        const res = await app.inject({
          method: 'GET',
          url: '/api/v1/incidents',
          headers: { authorization: 'Bearer invalid.jwt.token' },
        });
        expect(res.statusCode).toBe(401);
      }

      const blocked = await app.inject({
        method: 'GET',
        url: '/api/v1/incidents',
        headers: { authorization: 'Bearer invalid.jwt.token' },
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error).toBe('RATE_LIMITED');
      expect(keys.every((k) => k.startsWith('audittrail:rl:api:ip:'))).toBe(true);
      expect((pool.connect as jest.Mock).mock.calls.length).toBe(0);
    } finally {
      await app.close();
    }
  });

  it('4-5 & 8. enforces Stage 2 post-auth per-actor keys and ignores forged x-tenant-id / x-user-id headers', async () => {
    const { client, keys } = createFakeRedisClient();
    const { pool } = createAuthMockPool({
      a1: { orgId: orgA, actorId: actorA1 },
      a2: { orgId: orgA, actorId: actorA2 },
    });
    const app = buildTestApp(client, pool);
    await app.ready();

    try {
      const tokenA1 = await signHs256AccessToken(jwtSecret, orgA, actorA1);
      const tokenA2 = await signHs256AccessToken(jwtSecret, orgA, actorA2);

      for (let i = 0; i < 30; i++) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/ai/incident-analysis',
          headers: {
            authorization: `Bearer ${tokenA1}`,
            'x-tenant-id': orgB,
            'x-user-id': actorB1,
          },
          payload: {},
        });
        expect(res.statusCode).not.toBe(429);
      }

      const limitedA1 = await app.inject({
        method: 'POST',
        url: '/api/v1/ai/incident-analysis',
        headers: {
          authorization: `Bearer ${tokenA1}`,
          'x-tenant-id': orgB,
          'x-user-id': actorB1,
        },
        payload: {},
      });
      expect(limitedA1.statusCode).toBe(429);
      expect(limitedA1.headers['retry-after']).toBeDefined();

      // Actor A2 in same Org A has an independent actor counter
      const okA2 = await app.inject({
        method: 'POST',
        url: '/api/v1/ai/incident-analysis',
        headers: { authorization: `Bearer ${tokenA2}` },
        payload: {},
      });
      expect(okA2.statusCode).not.toBe(429);

      // Verify keys use verified orgA/actorA1 and never forged orgB/actorB1
      expect(keys.some((k) => k === `audittrail:rl:api:tenant:${orgA}:actor:${actorA1}:/api/v1/ai/incident-analysis`)).toBe(true);
      expect(keys.some((k) => k.includes(orgB) || k.includes(actorB1))).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('6-7. enforces shared tenant aggregate counter across actors and isolates Tenant A from Tenant B on same IP', async () => {
    const { client } = createFakeRedisClient();
    const { pool } = createAuthMockPool({
      a1: { orgId: orgA, actorId: actorA1 },
      a2: { orgId: orgA, actorId: actorA2 },
      a3: { orgId: orgA, actorId: actorA3 },
      a4: { orgId: orgA, actorId: actorA4 },
      b1: { orgId: orgB, actorId: actorB1 },
    });
    const app = buildTestApp(client, pool);
    await app.ready();

    try {
      // /api/v1/analytics/reports/generate: actor=20, tenant=60
      for (const actor of [actorA1, actorA2, actorA3]) {
        const tok = await signHs256AccessToken(jwtSecret, orgA, actor);
        for (let i = 0; i < 20; i++) {
          const res = await app.inject({
            method: 'POST',
            url: '/api/v1/analytics/reports/generate',
            headers: { authorization: `Bearer ${tok}` },
            payload: {},
          });
          expect(res.statusCode).not.toBe(429);
        }
      }

      // 4th actor in Org A hits tenant aggregate limit (60) on request #1
      const tokA4 = await signHs256AccessToken(jwtSecret, orgA, actorA4);
      const blockedA4 = await app.inject({
        method: 'POST',
        url: '/api/v1/analytics/reports/generate',
        headers: { authorization: `Bearer ${tokA4}` },
        payload: {},
      });
      expect(blockedA4.statusCode).toBe(429);

      // Tenant B on the exact same IP is unaffected
      const tokB1 = await signHs256AccessToken(jwtSecret, orgB, actorB1);
      const okB1 = await app.inject({
        method: 'POST',
        url: '/api/v1/analytics/reports/generate',
        headers: { authorization: `Bearer ${tokB1}` },
        payload: {},
      });
      expect(okB1.statusCode).not.toBe(429);
    } finally {
      await app.close();
    }
  });

  it('9. Stage 2 fails closed with 401 UNAUTHENTICATED when authContext is missing', async () => {
    const app = Fastify();
    const hook = createTenantActorRateLimitHook({ store: createInMemoryRateLimitStore() });
    app.addHook('preHandler', hook);
    app.get('/test', async () => ({ ok: true }));
    await app.ready();

    try {
      const res = await app.inject({ method: 'GET', url: '/test' });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('UNAUTHENTICATED');
    } finally {
      await app.close();
    }
  });

  it('10-11. normalizes dynamic route IDs to parameterized pattern and unmatched 404s to __unmatched__', async () => {
    const { client, keys } = createFakeRedisClient();
    const { pool } = createAuthMockPool({ a1: { orgId: orgA, actorId: actorA1 } });
    const app = buildTestApp(client, pool);
    await app.ready();

    try {
      const tok = await signHs256AccessToken(jwtSecret, orgA, actorA1);
      await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${crypto.randomUUID()}/download-url`,
        headers: { authorization: `Bearer ${tok}` },
      });
      await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${crypto.randomUUID()}/download-url`,
        headers: { authorization: `Bearer ${tok}` },
      });
      await app.inject({
        method: 'GET',
        url: '/api/v1/nonexistent-scanner-path-' + crypto.randomUUID(),
      });

      expect(keys).toContain(`audittrail:rl:api:tenant:${orgA}:actor:${actorA1}:/api/v1/documents/:id/download-url`);
      expect(resolveStableRoutePattern({ routeOptions: {} } as any)).toBe('__unmatched__');
      expect(keys.some((k) => k.includes('nonexistent-scanner-path'))).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('12-13. fails closed with 503 RATE_LIMIT_STORE_UNAVAILABLE on Redis error in Stage 1 and Stage 2', async () => {
    // Stage 1 failure
    const s1 = createFakeRedisClient({ failOnPrefix: ':ip:' });
    const { pool } = createAuthMockPool({ a1: { orgId: orgA, actorId: actorA1 } });
    const app1 = buildTestApp(s1.client, pool);
    await app1.ready();
    try {
      const res = await app1.inject({ method: 'GET', url: '/api/v1/incidents' });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('RATE_LIMIT_STORE_UNAVAILABLE');
    } finally {
      await app1.close();
    }

    // Stage 2 failure
    const s2 = createFakeRedisClient({ failOnPrefix: ':tenant:' });
    const app2 = buildTestApp(s2.client, pool);
    await app2.ready();
    try {
      const tok = await signHs256AccessToken(jwtSecret, orgA, actorA1);
      const res = await app2.inject({
        method: 'GET',
        url: '/api/v1/incidents',
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error).toBe('RATE_LIMIT_STORE_UNAVAILABLE');
    } finally {
      await app2.close();
    }
  });

  it('14. auth sibling routes (/api/v1/auth/*) use shared Redis once and are not double-limited by apiV1 Stage 1/2', async () => {
    const { client, keys } = createFakeRedisClient();
    const { pool } = createAuthMockPool({});
    const app = buildTestApp(client, pool);
    await app.ready();

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { email: 'test@example.com', password: 'wrong' },
      });
      expect(res.statusCode).not.toBe(503);
      expect(keys.length).toBe(1);
      expect(keys[0]).toMatch(/^rl:auth:auth:ip:.*:\/api\/v1\/auth\/login$/);
    } finally {
      await app.close();
    }
  });

  it('15. concurrent requests preserve atomic counter behavior', async () => {
    const { client, counts } = createFakeRedisClient();
    const { pool } = createAuthMockPool({ a1: { orgId: orgA, actorId: actorA1 } });
    const app = buildTestApp(client, pool);
    await app.ready();

    try {
      const tok = await signHs256AccessToken(jwtSecret, orgA, actorA1);
      const responses = await Promise.all(
        Array.from({ length: 25 }, () =>
          app.inject({
            method: 'POST',
            url: '/api/v1/analytics/reports/generate',
            headers: { authorization: `Bearer ${tok}` },
            payload: {},
          })
        )
      );
      const okCount = responses.filter((r) => r.statusCode !== 429).length;
      const limitedCount = responses.filter((r) => r.statusCode === 429).length;
      expect(okCount).toBe(20);
      expect(limitedCount).toBe(5);
      expect(counts.get(`audittrail:rl:api:tenant:${orgA}:actor:${actorA1}:/api/v1/analytics/reports/generate`)).toBe(25);
    } finally {
      await app.close();
    }
  });

  it('16. specific route limits take precedence over default /api/v1/*', () => {
    expect(getAuthenticatedRateLimitRule('/api/v1/analytics/reports/generate')).toEqual({ actorMax: 20, tenantMax: 60 });
    expect(getAuthenticatedRateLimitRule('/api/v1/ai/analyze-incident')).toEqual({ actorMax: 30, tenantMax: 120 });
    expect(getAuthenticatedRateLimitRule('/api/v1/audit/verify')).toEqual({ actorMax: 30, tenantMax: 120 });
    expect(getAuthenticatedRateLimitRule('/api/v1/documents/:id/download-url')).toEqual({ actorMax: 60, tenantMax: 300 });
    expect(getAuthenticatedRateLimitRule('/api/v1/incidents')).toEqual({ actorMax: 240, tenantMax: 1000 });
  });

  describe('Production Redis Fail-Closed Guard & Auth Routes Distributed Rate Limiting', () => {
    function makeDeployConfig(overrides: Partial<AppConfig> = {}): AppConfig {
      return {
        ...baseConfig,
        environment: 'production',
        databaseUrl: 'postgres://user:pass@db.internal:5432/audittrail',
        s3AccessKeyId: 'test-key',
        s3SecretAccessKey: 'test-secret',
        s3Bucket: 'test-bucket',
        allowInsecureDevHeaderBypass: false,
        rateLimitRedisUrl: 'rediss://user:supersecret@redis.internal:6380',
        requireDistributedRateLimit: true,
        auth: {
          ...baseConfig.auth,
          standaloneAuthEnabled: true,
          jwtSecret: 'test-hs256-secret-key-at-least-32-chars-long!',
          email: {
            ...baseConfig.auth.email,
            provider: 'resend',
            resendApiKey: 're_test_123',
            fromAddress: 'noreply@example.com',
          },
          argon2: {
            ...baseConfig.auth.argon2,
            memoryCostKiB: 19456,
          },
        },
        ...overrides,
      };
    }

    it('17. production and staging fail startup when Redis config or REQUIRE_DISTRIBUTED_RATE_LIMIT is missing/invalid', () => {
      for (const env of ['production', 'staging'] as const) {
        expect(() =>
          validateProductionDeploymentConfig(
            makeDeployConfig({ environment: env, rateLimitRedisUrl: undefined })
          )
        ).toThrow(/RATE_LIMIT_REDIS_URL/);

        expect(() =>
          validateProductionDeploymentConfig(
            makeDeployConfig({ environment: env, requireDistributedRateLimit: false })
          )
        ).toThrow(/REQUIRE_DISTRIBUTED_RATE_LIMIT=true/);

        expect(() =>
          validateDistributedRateLimitConfig(env, 'redis://user:supersecret@redis.internal:6379', true)
        ).toThrow(/rediss:\/\//);

        let caughtMsg = '';
        try {
          validateDistributedRateLimitConfig(env, 'not a url with secret-token-xyz', true);
        } catch (err) {
          caughtMsg = err instanceof Error ? err.message : String(err);
        }
        expect(caughtMsg).toContain('RATE_LIMIT_REDIS_URL');
        expect(caughtMsg).not.toContain('secret-token-xyz');

        expect(() => buildServer({ environmentOverride: env })).toThrow(
          /Distributed Redis rate-limit client is required/
        );
      }
    });

    it('18. production and staging with Redis client succeed and never use in-memory fallback', async () => {
      for (const env of ['production', 'staging'] as const) {
        const { client, keys } = createFakeRedisClient();
        const { pool } = createAuthMockPool({ a1: { orgId: orgA, actorId: actorA1 } });
        const app = buildServer({
          environmentOverride: env,
          rateLimitRedisClient: client,
          authConfigOverride: {
            ...buildAuthConfigFromEnv(),
            standaloneAuthEnabled: true,
            jwtSecret,
            allowedFrontendOrigins: ['https://audittrail-ui.vercel.app'],
          },
          poolOverride: pool,
        });
        await app.ready();
        try {
          const tok = await signHs256AccessToken(jwtSecret, orgA, actorA1);
          await app.inject({
            method: 'GET',
            url: '/api/v1/incidents',
            headers: { authorization: `Bearer ${tok}` },
          });
          await app.inject({
            method: 'POST',
            url: '/api/v1/auth/login',
            payload: { email: 'test@example.com', password: 'wrong' },
          });
          expect(keys.some((k) => k.includes(':api:ip:'))).toBe(true);
          expect(keys.some((k) => k.includes(':api:tenant:'))).toBe(true);
          expect(keys.some((k) => k.includes('rl:auth:auth:ip:'))).toBe(true);
        } finally {
          await app.close();
        }
      }
    });

    it('19. development and test environments retain bounded in-memory fallback', async () => {
      for (const env of ['development', 'test'] as const) {
        const app = buildServer({ environmentOverride: env });
        await app.ready();
        try {
          const res = await app.inject({ method: 'GET', url: '/health' });
          expect(res.statusCode).toBe(200);
        } finally {
          await app.close();
        }
      }
    });

    it('20. Redis client initialization failure prevents startup without leaking credentials', async () => {
      const cfg = makeDeployConfig({
        environment: 'production',
        rateLimitRedisUrl: 'rediss://admin:TOP_SECRET_PASS_999@redis.internal:6380',
      });
      let closeCalled = false;
      let errMessage = '';
      try {
        await initializeServerWithConfig(cfg, {
          redisClientFactory: () => ({
            eval: async () => [1, 60000],
            ping: async () => {
              throw new Error('TLS handshake failed for rediss://admin:TOP_SECRET_PASS_999@redis.internal:6380');
            },
            close: async () => {
              closeCalled = true;
            },
          }),
        });
      } catch (err) {
        errMessage = err instanceof Error ? err.message : String(err);
      }
      expect(closeCalled).toBe(true);
      expect(errMessage).toBe('Distributed Redis rate-limit client failed initialization');
      expect(errMessage).not.toContain('TOP_SECRET_PASS_999');
      expect(errMessage).not.toContain('redis.internal');
    });

    it('21. multiple simulated backend instances share auth Redis counters, enforce loginMax & refreshMax, and ignore query/header spoofing', async () => {
      const { client, keys } = createFakeRedisClient();
      const { pool } = createAuthMockPool({});
      const baseAuth = buildAuthConfigFromEnv();
      const authCfg = {
        ...baseAuth,
        standaloneAuthEnabled: true,
        jwtSecret,
        allowedFrontendOrigins: ['https://audittrail-ui.vercel.app'],
        rateLimits: {
          ...baseAuth.rateLimits,
          windowMs: 60_000,
          loginMax: 3,
          refreshMax: 2,
        },
      };

      const app1 = buildServer({
        environmentOverride: 'production',
        rateLimitRedisClient: client,
        authConfigOverride: authCfg,
        poolOverride: pool,
      });
      const app2 = buildServer({
        environmentOverride: 'production',
        rateLimitRedisClient: client,
        authConfigOverride: authCfg,
        poolOverride: pool,
      });
      await Promise.all([app1.ready(), app2.ready()]);

      try {
        // Alternate between app1 and app2 with varying query strings and spoofed headers
        const r1 = await app1.inject({
          method: 'POST',
          url: '/api/v1/auth/login?attempt=1',
          headers: { 'x-tenant-id': 'spoof-1', 'x-user-id': 'spoof-u1' },
          payload: { email: 'test@example.com', password: 'wrong' },
        });
        const r2 = await app2.inject({
          method: 'POST',
          url: '/api/v1/auth/login?attempt=2&noise=abc',
          headers: { 'x-tenant-id': 'spoof-2', 'x-user-id': 'spoof-u2' },
          payload: { email: 'test@example.com', password: 'wrong' },
        });
        const r3 = await app1.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'test@example.com', password: 'wrong' },
        });
        const r4 = await app2.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'test@example.com', password: 'wrong' },
        });

        expect(r1.statusCode).not.toBe(429);
        expect(r2.statusCode).not.toBe(429);
        expect(r3.statusCode).not.toBe(429);
        expect(r4.statusCode).toBe(429);
        expect(r4.json().error).toBe('RATE_LIMITED');

        // All 4 login requests map to the single stable key without query string or spoofed headers
        const loginKeys = keys.filter((k) => k.includes('/api/v1/auth/login'));
        expect(new Set(loginKeys).size).toBe(1);
        expect(loginKeys[0]).not.toContain('attempt=');
        expect(loginKeys[0]).not.toContain('spoof-');

        // Refresh endpoint retains its configured refreshMax (2) across instances
        const rf1 = await app1.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          headers: { origin: 'https://audittrail-ui.vercel.app' },
        });
        const rf2 = await app2.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          headers: { origin: 'https://audittrail-ui.vercel.app' },
        });
        const rf3 = await app1.inject({
          method: 'POST',
          url: '/api/v1/auth/refresh',
          headers: { origin: 'https://audittrail-ui.vercel.app' },
        });
        expect(rf1.statusCode).toBe(401); // Refresh cookie missing (auth behavior preserved)
        expect(rf2.statusCode).toBe(401);
        expect(rf3.statusCode).toBe(429);
      } finally {
        await Promise.all([app1.close(), app2.close()]);
      }
    });

    it('22. Redis outage returns 503 RATE_LIMIT_STORE_UNAVAILABLE in production and recovers when Redis returns', async () => {
      let outage = true;
      let count = 0;
      const flakyRedis: RedisRateLimitClient = {
        eval: async () => {
          if (outage) {
            throw new Error('ECONNREFUSED rediss://secret@redis.internal:6380');
          }
          count += 1;
          return [count, 60000];
        },
      };
      const { pool } = createAuthMockPool({});
      const app = buildServer({
        environmentOverride: 'production',
        rateLimitRedisClient: flakyRedis,
        authConfigOverride: {
          ...buildAuthConfigFromEnv(),
          standaloneAuthEnabled: true,
          jwtSecret,
        },
        poolOverride: pool,
      });
      await app.ready();

      try {
        const failAuthRes = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'test@example.com', password: 'wrong' },
        });
        expect(failAuthRes.statusCode).toBe(503);
        expect(failAuthRes.json().error).toBe('RATE_LIMIT_STORE_UNAVAILABLE');
        expect(JSON.stringify(failAuthRes.json())).not.toContain('redis.internal');
        expect(JSON.stringify(failAuthRes.json())).not.toContain('secret');

        const failApiRes = await app.inject({
          method: 'GET',
          url: '/api/v1/incidents',
        });
        expect(failApiRes.statusCode).toBe(503);
        expect(failApiRes.json().error).toBe('RATE_LIMIT_STORE_UNAVAILABLE');

        // Recovery
        outage = false;
        const recoveredAuthRes = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'test@example.com', password: 'wrong' },
        });
        expect(recoveredAuthRes.statusCode).not.toBe(503);
      } finally {
        await app.close();
      }
    });
  });
});

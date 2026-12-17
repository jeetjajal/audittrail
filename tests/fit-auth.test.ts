import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { AppEnvironment, config, resolveEnvironment, validateRuntimeSecurityConfig } from '../src/config';
import { createForgeInvocationVerifier } from '../src/middleware/fit-verifier';
import { buildServer } from '../src/server';

function createMockReply() {
  const state: { statusCode: number; body: unknown } = { statusCode: 200, body: undefined };
  const reply = {
    status(code: number) {
      state.statusCode = code;
      return reply;
    },
    send(payload: unknown) {
      state.body = payload;
      return reply;
    },
  } as unknown as FastifyReply;
  return { reply, state };
}

describe('Atlassian Forge Remote - FIT Auth, Header Bypass & Error Hygiene Security Tests', () => {
  let app: FastifyInstance;
  let localJwks: ReturnType<typeof createLocalJWKSet>;
  let trustedPrivateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let untrustedPrivateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

  beforeAll(async () => {
    const trustedPair = await generateKeyPair('RS256');
    const untrustedPair = await generateKeyPair('RS256');
    trustedPrivateKey = trustedPair.privateKey;
    untrustedPrivateKey = untrustedPair.privateKey;

    const publicJwk = await exportJWK(trustedPair.publicKey);
    publicJwk.kid = 'test-key-1';
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';

    localJwks = createLocalJWKSet({ keys: [publicJwk] });
    app = buildServer({ fitJwksOverride: localJwks });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Core FIT JWT Verification & Error Hygiene (SEC-12, SEC-14)', () => {
    it('should reject requests missing Authorization header with 401 UNAUTHORIZED', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/incidents',
      });

      expect(response.statusCode).toBe(401);
      const body = JSON.parse(response.body);
      expect(body.error).toBe('UNAUTHORIZED');
      expect(body.details).toBeUndefined();
    });

    it('should accept legitimate signed Forge FIT invocation token and populate forgeContext', async () => {
      const token = await new SignJWT({
        app: { id: config.forgeAppId },
        installation: { id: 'inst-valid-001' },
        context: { cloudId: 'cloud-valid-001' },
        principal: { accountId: 'acc-valid-001' },
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
        .setIssuer('forge/invocation-token')
        .setAudience(config.forgeAppAri)
        .setExpirationTime('10m')
        .sign(trustedPrivateKey);

      const warnMock = jest.fn();
      const verifier = createForgeInvocationVerifier({
        jwksResolver: localJwks,
        environment: 'production',
        allowInsecureDevHeaderBypass: false,
      });
      const req = {
        headers: { authorization: `Bearer ${token}` },
        correlationId: 'corr-fit-ok',
        log: { warn: warnMock },
      } as unknown as FastifyRequest;
      const { reply, state } = createMockReply();

      await verifier(req, reply);

      expect(state.statusCode).toBe(200);
      expect(state.body).toBeUndefined();
      expect(req.forgeContext).toEqual({
        installationId: 'inst-valid-001',
        cloudId: 'cloud-valid-001',
        appId: config.forgeAppId,
        accountId: 'acc-valid-001',
        isAppInvocation: false,
      });
      expect(warnMock).not.toHaveBeenCalled();
    });

    it('should reject tokens with invalid issuer, wrong audience, bad signature, or expired exp without exposing internal details', async () => {
      const invalidCases = [
        await new SignJWT({
          app: { id: config.forgeAppId },
          installation: { id: 'inst-test-123' },
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
          .setIssuer('https://rogue-issuer.com')
          .setAudience(config.forgeAppAri)
          .setExpirationTime('1h')
          .sign(trustedPrivateKey),
        await new SignJWT({
          app: { id: config.forgeAppId },
          installation: { id: 'inst-test-123' },
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
          .setIssuer('forge/invocation-token')
          .setAudience('ari:cloud:ecosystem::app/unauthorized-app-999')
          .setExpirationTime('1h')
          .sign(trustedPrivateKey),
        await new SignJWT({
          app: { id: config.forgeAppId },
          installation: { id: 'inst-test-123' },
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
          .setIssuer('forge/invocation-token')
          .setAudience(config.forgeAppAri)
          .setExpirationTime('1h')
          .sign(untrustedPrivateKey),
        await new SignJWT({
          app: { id: config.forgeAppId },
          installation: { id: 'inst-test-123' },
        })
          .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
          .setIssuer('forge/invocation-token')
          .setAudience(config.forgeAppAri)
          .setExpirationTime('-10s')
          .sign(trustedPrivateKey),
      ];

      for (const token of invalidCases) {
        const response = await app.inject({
          method: 'GET',
          url: '/api/v1/incidents',
          headers: { authorization: `Bearer ${token}` },
        });

        expect(response.statusCode).toBe(401);
        const body = JSON.parse(response.body);
        expect(body.error).toBe('INVALID_FORGE_INVOCATION_TOKEN');
        expect(body.message).toBe('Cryptographic signature verification or claim validation failed');
        expect(body.details).toBeUndefined();
      }
    });

    it('should log safe sanitized diagnostics server-side without logging raw tokens or authorization headers', async () => {
      const badToken = await new SignJWT({
        app: { id: config.forgeAppId },
        installation: { id: 'inst-test-123' },
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
        .setIssuer('https://evil.example')
        .setAudience(config.forgeAppAri)
        .setExpirationTime('1h')
        .sign(trustedPrivateKey);

      const warnMock = jest.fn();
      const verifier = createForgeInvocationVerifier({
        jwksResolver: localJwks,
        environment: 'production',
        allowInsecureDevHeaderBypass: false,
      });
      const req = {
        headers: { authorization: `Bearer ${badToken}` },
        correlationId: 'corr-fit-diag-1',
        log: { warn: warnMock },
      } as unknown as FastifyRequest;
      const { reply, state } = createMockReply();

      await verifier(req, reply);

      expect(state.statusCode).toBe(401);
      expect((state.body as Record<string, unknown>).details).toBeUndefined();
      expect(warnMock).toHaveBeenCalledTimes(1);

      const [logObj, logMsg] = warnMock.mock.calls[0] as [Record<string, unknown>, string];
      expect(logMsg).toBe('FIT verification failed');
      expect(logObj.event).toBe('FIT_VERIFICATION_FAILED');
      expect(logObj.errName).toBeDefined();
      expect(logObj.errCode).toBe('ERR_JWT_CLAIM_VALIDATION_FAILED');
      expect(logObj.correlationId).toBe('corr-fit-diag-1');

      const serializedLog = JSON.stringify(logObj);
      expect(serializedLog).not.toContain(badToken);
      expect(serializedLog).not.toContain('authorization');
    });
  });

  describe('Header Bypass Control, Startup Validation, CORS & Effective Environment (SEC-01)', () => {
    it('disables X-Tenant-Id bypass when flag is absent or explicitly false across all environments', async () => {
      const envs: AppEnvironment[] = ['development', 'test', 'staging', 'production'];
      for (const env of envs) {
        for (const flagVal of [undefined, false]) {
          const srv = buildServer({
            fitJwksOverride: localJwks,
            environmentOverride: env,
            ...(flagVal !== undefined ? { allowInsecureDevHeaderBypassOverride: flagVal } : {}),
            ...(env === 'staging' || env === 'production'
              ? { rateLimitRedisClient: { eval: async () => [1, 60000] } }
              : {}),
          });
          await srv.ready();
          try {
            const res = await srv.inject({
              method: 'GET',
              url: '/api/v1/incidents',
              headers: {
                'x-tenant-id': '0164113a-f28f-407f-8e42-9c2c0a124a38',
                'x-user-id': '11111111-1111-1111-1111-111111111111',
              },
            });
            expect(res.statusCode).toBe(401);
            expect(JSON.parse(res.body).error).toBe('UNAUTHORIZED');
          } finally {
            await srv.close();
          }
        }
      }
    });

    it('permits X-Tenant-Id bypass ONLY in development/test when explicitly enabled and never in staging/production', async () => {
      for (const allowedEnv of ['development', 'test'] as const) {
        const verifier = createForgeInvocationVerifier({
          jwksResolver: localJwks,
          environment: allowedEnv,
          allowInsecureDevHeaderBypass: true,
        });
        const req = {
          headers: {
            'x-tenant-id': '0164113a-f28f-407f-8e42-9c2c0a124a38',
            'x-user-id': '11111111-1111-1111-1111-111111111111',
          },
          correlationId: 'corr-dev-bypass',
          log: { warn: jest.fn() },
        } as unknown as FastifyRequest;
        const { reply, state } = createMockReply();

        await verifier(req, reply);
        expect(state.statusCode).toBe(200);
        expect(req.tenantOrganizationId).toBe('0164113a-f28f-407f-8e42-9c2c0a124a38');
        expect(req.forgeContext?.accountId).toBe('11111111-1111-1111-1111-111111111111');
      }

      // Defense-in-depth: even if allowInsecureDevHeaderBypass=true reached verifier directly, staging/prod reject
      for (const strictEnv of ['staging', 'production'] as const) {
        const verifier = createForgeInvocationVerifier({
          jwksResolver: localJwks,
          environment: strictEnv,
          allowInsecureDevHeaderBypass: true,
        });
        const req = {
          headers: {
            'x-tenant-id': '0164113a-f28f-407f-8e42-9c2c0a124a38',
            'x-user-id': '11111111-1111-1111-1111-111111111111',
          },
          correlationId: 'corr-strict-deny',
          log: { warn: jest.fn() },
        } as unknown as FastifyRequest;
        const { reply, state } = createMockReply();

        await verifier(req, reply);
        expect(state.statusCode).toBe(401);
        expect(req.tenantOrganizationId).toBeUndefined();
      }
    });

    it('fails startup if ALLOW_INSECURE_DEV_HEADER_BYPASS is enabled in staging or production', () => {
      expect(() =>
        buildServer({
          fitJwksOverride: localJwks,
          environmentOverride: 'staging',
          allowInsecureDevHeaderBypassOverride: true,
        })
      ).toThrow(/ALLOW_INSECURE_DEV_HEADER_BYPASS/);

      expect(() =>
        buildServer({
          fitJwksOverride: localJwks,
          environmentOverride: 'production',
          allowInsecureDevHeaderBypassOverride: true,
        })
      ).toThrow(/ALLOW_INSECURE_DEV_HEADER_BYPASS/);

      expect(() => validateRuntimeSecurityConfig('staging', true)).toThrow(/forbidden/);
      expect(() => validateRuntimeSecurityConfig('production', true)).toThrow(/forbidden/);
      expect(() => resolveEnvironment('invalid_env')).toThrow(/Unsupported NODE_ENV/);
    });

    it('excludes X-Tenant-Id and X-User-Id from CORS allowedHeaders while preserving auth headers', async () => {
      for (const env of ['development', 'staging', 'production'] as const) {
        const srv = buildServer({
          fitJwksOverride: localJwks,
          environmentOverride: env,
          ...(env === 'development' ? { allowInsecureDevHeaderBypassOverride: true } : {}),
          ...(env === 'staging' || env === 'production'
            ? {
                rateLimitRedisClient: {
                  eval: async () => [1, 60000],
                },
              }
            : {}),
        });
        await srv.ready();
        try {
          const preflight = await srv.inject({
            method: 'OPTIONS',
            url: '/api/v1/auth/login',
            headers: {
              origin: 'http://localhost:3001',
              'access-control-request-method': 'POST',
              'access-control-request-headers': 'content-type,authorization,x-csrf-token,x-tenant-id',
            },
          });
          expect(preflight.statusCode).toBe(204);
          const allowed = String(preflight.headers['access-control-allow-headers'] || '').toLowerCase();
          expect(allowed).toContain('authorization');
          expect(allowed).toContain('x-csrf-token');
          expect(allowed).not.toContain('x-tenant-id');
          expect(allowed).not.toContain('x-user-id');
        } finally {
          await srv.close();
        }
      }
    });

    it('uses effectiveEnvironment consistently in global error handling for staging and production', async () => {
      for (const env of ['staging', 'production'] as const) {
        const srv = buildServer({
          fitJwksOverride: localJwks,
          environmentOverride: env,
          rateLimitRedisClient: { eval: async () => [1, 60000] },
        });
        srv.get('/test-internal-boom', async () => {
          throw new Error('sensitive_sql_error_leak_check');
        });
        await srv.ready();
        try {
          const res = await srv.inject({
            method: 'GET',
            url: '/test-internal-boom',
          });
          expect(res.statusCode).toBe(500);
          const body = JSON.parse(res.body);
          expect(body.message).toBe('An unexpected internal error occurred');
          expect(res.body).not.toContain('sensitive_sql_error_leak_check');
        } finally {
          await srv.close();
        }
      }
    });
  });
});

import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { Pool } from 'pg';
import { z } from 'zod';
import {
  AuthConfig,
  AuthContextService,
  AuthServiceError,
  EmailOutboxRepository,
  EmailOutboxService,
  EmailProvider,
  OutboxCrypto,
  PasswordAuthService,
  PasswordService,
  TenantTransactionRunner,
  TokenService,
  constantTimeEqual,
  createEmailProvider,
  generateOpaqueToken,
} from '../auth';
import { config } from '../config';
import {
  RedisRateLimitClient,
  createRedisRateLimitStoreClass,
  resolveStableRoutePattern,
} from '../middleware/redis-rate-limit';
import { dbPool, withTenantTransaction } from '../middleware/tenant-context';

export const REFRESH_COOKIE_NAME = 'at_refresh_token';
export const CSRF_COOKIE_NAME = 'at_csrf_token';

export interface AuthRoutesOptions {
  authConfig?: AuthConfig;
  emailProvider?: EmailProvider;
  emailOutboxService?: EmailOutboxService;
  autoStartOutboxWorker?: boolean;
  pool?: Pool;
  runInTenantTx?: TenantTransactionRunner;
  environment?: 'development' | 'staging' | 'production' | 'test';
  rateLimitRedisClient?: RedisRateLimitClient;
}

const registerSchema = z
  .object({
    organizationName: z.string().trim().min(2).max(200),
    organizationSlug: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
      .min(2)
      .max(80)
      .optional(),
    email: z.string().trim().email().max(255),
    password: z.string().min(12).max(1024),
    fullName: z.string().trim().min(2).max(200),
    jobTitle: z.string().trim().max(150).optional(),
    department: z.string().trim().max(100).optional(),
  })
  .strict();

const verifyEmailSchema = z
  .object({
    token: z.string().trim().min(16).max(512),
  })
  .strict();

const emailOnlySchema = z
  .object({
    email: z.string().trim().email().max(255),
  })
  .strict();

const loginSchema = z
  .object({
    email: z.string().trim().email().max(255),
    password: z.string().min(1).max(1024),
  })
  .strict();

const resetPasswordSchema = z
  .object({
    token: z.string().trim().min(16).max(512),
    newPassword: z.string().min(12).max(1024),
  })
  .strict();

function buildCookieOptions(isProduction: boolean, httpOnly: boolean, maxAgeSeconds: number) {
  return {
    httpOnly,
    secure: isProduction,
    sameSite: (isProduction ? 'none' : 'lax') as 'none' | 'lax',
    path: '/api/v1/auth',
    maxAge: maxAgeSeconds,
  };
}

function clearAuthCookies(reply: FastifyReply, isProduction: boolean): void {
  const refreshOpts = buildCookieOptions(isProduction, true, 0);
  const csrfOpts = buildCookieOptions(isProduction, false, 0);
  reply.clearCookie(REFRESH_COOKIE_NAME, refreshOpts);
  reply.clearCookie(CSRF_COOKIE_NAME, csrfOpts);
}

function setAuthCookies(
  reply: FastifyReply,
  refreshToken: string,
  csrfToken: string,
  isProduction: boolean,
  maxAgeSeconds: number
): void {
  reply.setCookie(
    REFRESH_COOKIE_NAME,
    refreshToken,
    buildCookieOptions(isProduction, true, maxAgeSeconds)
  );
  reply.setCookie(
    CSRF_COOKIE_NAME,
    csrfToken,
    buildCookieOptions(isProduction, false, maxAgeSeconds)
  );
}

function validateOriginAndCsrf(
  req: FastifyRequest,
  authConfig: AuthConfig,
  requireCsrfIfCookiePresent: boolean,
  requireOriginInStrictEnvs: boolean
): void {
  const originHeader = req.headers.origin;
  const refererHeader = req.headers.referer;
  const refreshCookie = req.cookies?.[REFRESH_COOKIE_NAME];

  if (typeof originHeader === 'string' && originHeader.length > 0) {
    if (!authConfig.allowedFrontendOrigins.includes(originHeader)) {
      throw new AuthServiceError('FORBIDDEN', 'Origin is not authorized for authentication requests', 403);
    }
  } else if (typeof refererHeader === 'string' && refererHeader.length > 0) {
    let refererOrigin: string | null = null;
    try {
      refererOrigin = new URL(refererHeader).origin;
    } catch {
      refererOrigin = null;
    }
    if (!refererOrigin || !authConfig.allowedFrontendOrigins.includes(refererOrigin)) {
      throw new AuthServiceError('FORBIDDEN', 'Referer origin is not authorized for authentication requests', 403);
    }
  } else if (requireOriginInStrictEnvs && refreshCookie) {
    throw new AuthServiceError(
      'FORBIDDEN',
      'Origin or Referer header is required for cookie-authenticated requests',
      403
    );
  }

  if (requireCsrfIfCookiePresent && refreshCookie) {
    const cookieCsrf = req.cookies?.[CSRF_COOKIE_NAME];
    const headerCsrfRaw = req.headers['x-csrf-token'];
    const headerCsrf = typeof headerCsrfRaw === 'string' ? headerCsrfRaw : undefined;

    if (!cookieCsrf || !headerCsrf || !constantTimeEqual(cookieCsrf, headerCsrf)) {
      throw new AuthServiceError('CSRF_INVALID', 'Invalid or missing CSRF verification token', 403);
    }
  }
}

function extractClientMeta(req: FastifyRequest) {
  const rawIdem = req.headers['x-idempotency-key'];
  const idempotencyKey =
    typeof rawIdem === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(rawIdem.trim())
      ? rawIdem.trim()
      : undefined;

  return {
    ipAddress: req.ip,
    userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
    correlationId: req.correlationId,
    idempotencyKey,
    logger: req.log,
  };
}

const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1).max(256),
    newPassword: z.string().min(12).max(256),
  })
  .strict();

function parseBody<T>(schema: z.ZodType<T>, rawBody: unknown): T {
  const parsed = schema.safeParse(rawBody);
  if (!parsed.success) {
    const issueFields = parsed.error.issues.map((i) => i.path.join('.') || 'body');
    throw new AuthServiceError(
      'UNAUTHORIZED',
      `Invalid authentication request payload (${issueFields.join(', ')})`,
      400
    );
  }
  return parsed.data;
}

function handleAuthError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AuthServiceError) {
    return reply.status(err.statusCode).send({
      statusCode: err.statusCode,
      error: err.code,
      message: err.message,
    });
  }
  return reply.status(500).send({
    statusCode: 500,
    error: 'INTERNAL_SERVER_ERROR',
    message: 'Authentication request could not be completed',
  });
}

export async function authRoutes(
  fastify: FastifyInstance,
  options: AuthRoutesOptions = {}
): Promise<void> {
  const authConfig = options.authConfig ?? config.auth;
  const environment = options.environment ?? config.environment;
  const isProduction = environment === 'production' || environment === 'staging';

  if (isProduction && !options.rateLimitRedisClient) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `Distributed Redis rate-limit client is required in '${environment}' environment`,
      500
    );
  }

  const authStoreClass = options.rateLimitRedisClient
    ? createRedisRateLimitStoreClass(options.rateLimitRedisClient, {
        timeWindowMs: authConfig.rateLimits.windowMs,
        keyPrefix: 'rl:auth:',
        environment,
      })
    : undefined;

  await fastify.register(rateLimit, {
    global: false,
    skipOnError: false,
    ...(authStoreClass ? { store: authStoreClass as any } : {}),
    keyGenerator: (req) => `auth:ip:${req.ip}:${resolveStableRoutePattern(req)}`,
    errorResponseBuilder: (_req, context) => {
      const err = new AuthServiceError(
        'RATE_LIMITED',
        `Too many authentication requests. Retry after ${Math.ceil(context.ttl / 1000)} seconds.`,
        429
      );
      err.name = 'RATE_LIMITED';
      return err;
    },
  });

  if (!authConfig.standaloneAuthEnabled || !authConfig.jwtSecret) {
    fastify.all('/*', async (_req, reply) => {
      return reply.status(503).send({
        statusCode: 503,
        error: 'SERVICE_UNAVAILABLE',
        message: 'Standalone email/password authentication is not enabled on this server',
      });
    });
    return;
  }

  const pool = options.pool ?? dbPool;
  const runInTenantTx = options.runInTenantTx ?? withTenantTransaction;
  const passwordService = new PasswordService(authConfig.argon2);
  const tokenService = new TokenService({
    jwtSecret: authConfig.jwtSecret,
    jwtIssuer: authConfig.jwtIssuer,
    jwtAudience: authConfig.jwtAudience,
    accessTokenTtlSeconds: authConfig.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: authConfig.refreshTokenTtlSeconds,
  });
  const authContextService = new AuthContextService(pool, runInTenantTx);
  const emailProvider = options.emailProvider ?? createEmailProvider(authConfig.email);

  let emailOutboxService = options.emailOutboxService;
  if (!emailOutboxService && authConfig.outbox.workerEnabled && authConfig.outbox.encryptionKey) {
    const outboxCrypto = new OutboxCrypto({
      activeKeyId: authConfig.outbox.encryptionKeyId,
      activeKey: authConfig.outbox.encryptionKey,
      previousKeys: authConfig.outbox.previousEncryptionKeys,
    });
    const outboxRepo = new EmailOutboxRepository(pool, runInTenantTx);
    emailOutboxService = new EmailOutboxService({
      repository: outboxRepo,
      crypto: outboxCrypto,
      emailProvider,
      outboxConfig: authConfig.outbox,
      logger: fastify.log,
    });
  }

  if (emailOutboxService) {
    const workerRef = emailOutboxService;
    const shouldStart = options.autoStartOutboxWorker ?? authConfig.outbox.workerEnabled;
    fastify.addHook('onReady', async () => {
      if (shouldStart) {
        workerRef.start();
      }
    });
    fastify.addHook('onClose', async () => {
      await workerRef.stop();
    });
  }

  const authService = new PasswordAuthService({
    pool,
    runInTenantTx,
    passwordService,
    tokenService,
    authContextService,
    emailProvider,
    authConfig,
    emailOutboxService,
  });

  const windowMs = authConfig.rateLimits.windowMs;

  // POST /api/v1/auth/register - Standalone organization & admin registration
  fastify.post(
    '/register',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.registerMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        const body = parseBody(registerSchema, req.body);
        const result = await authService.registerOrganization(body, extractClientMeta(req));
        return reply.status(202).send(result);
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/verify-email - Single-use email verification token consumption
  fastify.post(
    '/verify-email',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.verifyEmailMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        const body = parseBody(verifyEmailSchema, req.body);
        const result = await authService.verifyEmail(body.token, extractClientMeta(req));
        return reply.status(200).send(result);
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/resend-verification - Safe retry for email verification delivery
  fastify.post(
    '/resend-verification',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.verifyEmailMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        const body = parseBody(emailOnlySchema, req.body);
        const result = await authService.resendVerificationEmail(
          body.email,
          extractClientMeta(req)
        );
        return reply.status(202).send(result);
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/login - Email + Password authentication & HttpOnly refresh session setup
  fastify.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.loginMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        const body = parseBody(loginSchema, req.body);
        const session = await authService.login(body, extractClientMeta(req));
        const csrfToken = generateOpaqueToken(32);

        setAuthCookies(
          reply,
          session.refreshToken,
          csrfToken,
          isProduction,
          authConfig.refreshTokenTtlSeconds
        );

        return reply.status(200).send({
          accessToken: session.accessToken,
          tokenType: session.tokenType,
          expiresIn: session.expiresIn,
          csrfToken,
          authMethod: session.authContext.authMethod,
          user: session.user,
          organization: session.organization,
        });
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/refresh - Atomic refresh token rotation & reuse detection
  fastify.post(
    '/refresh',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.refreshMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        validateOriginAndCsrf(req, authConfig, true, isProduction);
        const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
        if (!rawRefreshToken) {
          throw new AuthServiceError('INVALID_TOKEN', 'Refresh session cookie is missing', 401);
        }

        const rotated = await authService.refreshSession(rawRefreshToken, extractClientMeta(req));
        const nextCsrfToken = generateOpaqueToken(32);

        setAuthCookies(
          reply,
          rotated.refreshToken,
          nextCsrfToken,
          isProduction,
          authConfig.refreshTokenTtlSeconds
        );

        return reply.status(200).send({
          accessToken: rotated.accessToken,
          tokenType: rotated.tokenType,
          expiresIn: rotated.expiresIn,
          csrfToken: nextCsrfToken,
        });
      } catch (err) {
        if (err instanceof AuthServiceError && err.statusCode === 401) {
          clearAuthCookies(reply, isProduction);
        }
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/logout - Idempotent single-session revocation
  fastify.post(
    '/logout',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.logoutMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        validateOriginAndCsrf(req, authConfig, true, isProduction);
        const rawRefreshToken = req.cookies?.[REFRESH_COOKIE_NAME];
        const result = await authService.logout(rawRefreshToken, extractClientMeta(req));
        clearAuthCookies(reply, isProduction);
        return reply.status(200).send(result);
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/logout-all - Revoke all active sessions for authenticated user in tenant
  fastify.post(
    '/logout-all',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.logoutMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        validateOriginAndCsrf(req, authConfig, false, isProduction);
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) {
          throw new AuthServiceError('UNAUTHORIZED', 'Bearer access token is required', 401);
        }

        const claims = await tokenService.verifyAccessToken(authHeader.slice(7));
        const result = await authService.logoutAll(
          claims.orgId,
          claims.sub,
          extractClientMeta(req),
          claims.sid
        );
        clearAuthCookies(reply, isProduction);
        return reply.status(200).send(result);
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/forgot-password - Non-enumerating password reset request
  fastify.post(
    '/forgot-password',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.forgotPasswordMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        const body = parseBody(emailOnlySchema, req.body);
        const result = await authService.forgotPassword(body.email, extractClientMeta(req));
        return reply.status(202).send(result);
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/reset-password - Consume single-use reset token & revoke all sessions
  fastify.post(
    '/reset-password',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.resetPasswordMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        const body = parseBody(resetPasswordSchema, req.body);
        const result = await authService.resetPassword(body, extractClientMeta(req));
        clearAuthCookies(reply, isProduction);
        return reply.status(200).send(result);
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );

  // POST /api/v1/auth/change-password - Authenticated password change & session revocation
  fastify.post(
    '/change-password',
    {
      config: {
        rateLimit: {
          max: authConfig.rateLimits.resetPasswordMax,
          timeWindow: windowMs,
        },
      },
    },
    async (req, reply) => {
      try {
        validateOriginAndCsrf(req, authConfig, false, isProduction);
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) {
          throw new AuthServiceError('UNAUTHORIZED', 'Bearer access token is required', 401);
        }

        const claims = await tokenService.verifyAccessToken(authHeader.slice(7));
        const body = parseBody(changePasswordSchema, req.body);
        const result = await authService.changePassword(
          claims.orgId,
          claims.sub,
          {
            currentPassword: body.currentPassword,
            newPassword: body.newPassword,
            sessionId: claims.sid,
          },
          extractClientMeta(req)
        );
        clearAuthCookies(reply, isProduction);
        return reply.status(200).send(result);
      } catch (err) {
        return handleAuthError(reply, err);
      }
    }
  );
}

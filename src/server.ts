import Fastify, { FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { Pool } from 'pg';
import {
  AppConfig,
  AppEnvironment,
  config,
  validateProductionDeploymentConfig,
  validateRuntimeSecurityConfig,
} from './config';
import {
  AuthConfig,
  AuthServiceError,
  EmailOutboxService,
  EmailProvider,
  TenantTransactionRunner,
  redactSensitiveData,
  validateAuthConfig,
} from './auth';
import { dbPool, withTenantTransaction } from './middleware/tenant-context';
import { FitJwksKeyResolver } from './middleware/fit-verifier';
import { createUnifiedApiAuth } from './middleware/auth-rbac';
import {
  ManagedRedisRateLimitClient,
  RedisRateLimitClient,
  createInMemoryRateLimitStore,
  createNodeRedisRateLimitClient,
  createRedisRateLimitStore,
  createRedisRateLimitStoreClass,
  createTenantActorRateLimitHook,
  resolveStableRoutePattern,
} from './middleware/redis-rate-limit';
import { databaseHealthRoutes, healthRoutes } from './routes/health';
import { authRoutes } from './routes/auth';
import { incidentRoutes } from './routes/incidents';
import { investigationRoutes } from './routes/investigations';
import { capaRoutes } from './routes/capas';
import { evidenceRoutes } from './routes/evidence';
import { approvalRoutes } from './routes/approvals';
import { signatureRoutes } from './routes/signatures';
import { aiRoutes } from './routes/ai';
import { auditRoutes } from './routes/audit';
import { analyticsRoutes } from './routes/analytics';
import { organizationRoutes } from './routes/organization';
import { userRoutes } from './routes/users';

declare module 'fastify' {
  interface FastifyInstance {
    pgPool: Pool;
  }
}

export interface BuildServerOptions {
  authConfigOverride?: AuthConfig;
  emailProviderOverride?: EmailProvider;
  emailOutboxServiceOverride?: EmailOutboxService;
  autoStartOutboxWorker?: boolean;
  poolOverride?: Pool;
  runInTenantTxOverride?: TenantTransactionRunner;
  environmentOverride?: AppEnvironment;
  allowInsecureDevHeaderBypassOverride?: boolean;
  fitJwksOverride?: FitJwksKeyResolver;
  trustProxyOverride?: boolean;
  rateLimitRedisClient?: RedisRateLimitClient;
}

const CORRELATION_ID_REGEX = /^[A-Za-z0-9._-]{1,64}$/;

export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const effectiveAuthConfig = options.authConfigOverride ?? config.auth;
  const effectiveEnvironment = options.environmentOverride ?? config.environment;
  const effectiveAllowDevHeaderBypass =
    options.allowInsecureDevHeaderBypassOverride ?? config.allowInsecureDevHeaderBypass;
  validateRuntimeSecurityConfig(effectiveEnvironment, effectiveAllowDevHeaderBypass);
  validateAuthConfig(effectiveAuthConfig);
  if (
    (effectiveEnvironment === 'production' || effectiveEnvironment === 'staging') &&
    !options.rateLimitRedisClient
  ) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `Distributed Redis rate-limit client is required in '${effectiveEnvironment}' environment`,
      500
    );
  }

  const app = Fastify({
    logger: {
      level: effectiveEnvironment === 'production' ? 'info' : 'debug',
      serializers: {
        req(req) {
          return {
            method: req.method,
            url: req.url,
            correlationId: req.correlationId,
          };
        },
      },
    },
    trustProxy: options.trustProxyOverride ?? config.trustProxy,
  });

  // Attach database pool
  const effectivePool = options.poolOverride ?? dbPool;
  const effectiveRunInTenantTx: TenantTransactionRunner =
    options.runInTenantTxOverride ??
    ((orgId, callback) => withTenantTransaction(orgId, callback, effectivePool));
  app.decorate('pgPool', effectivePool);

  // Register explicit CORS allowlist with credentials support for cross-origin Vercel + Render sessions
  app.register(cors, {
    origin: (origin, callback) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      if (effectiveAuthConfig.allowedFrontendOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(new AuthServiceError('FORBIDDEN', 'Origin not permitted by CORS policy', 403), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Correlation-ID',
      'X-CSRF-Token',
      'X-Idempotency-Key',
    ],
  });

  app.register(cookie);

  // Validated Correlation ID Middleware (prevents header/log CRLF injection)
  app.addHook('onRequest', async (req, reply) => {
    const incoming = req.headers['x-correlation-id'];
    const validIncoming =
      typeof incoming === 'string' && CORRELATION_ID_REGEX.test(incoming.trim())
        ? incoming.trim()
        : undefined;
    req.correlationId = validIncoming || crypto.randomUUID();
    reply.header('x-correlation-id', req.correlationId);
  });

  // Baseline Security Headers Hook
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'SAMEORIGIN');
    if (req.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
    }
    if (effectiveEnvironment === 'production' || effectiveEnvironment === 'staging') {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    return payload;
  });

  // Register public health checks: /health, /api/v1/health, /health/ready
  app.register(healthRoutes);

  // Register standalone Email/Password authentication routes (Phase B2)
  app.register(authRoutes, {
    prefix: '/api/v1/auth',
    authConfig: effectiveAuthConfig,
    emailProvider: options.emailProviderOverride,
    emailOutboxService: options.emailOutboxServiceOverride,
    autoStartOutboxWorker: options.autoStartOutboxWorker,
    pool: effectivePool,
    runInTenantTx: effectiveRunInTenantTx,
    environment: effectiveEnvironment,
    rateLimitRedisClient: options.rateLimitRedisClient,
  });

  // Protected API v1 Subsystem (Unified Forge FIT + Standalone Access JWT + Tenant RLS + RBAC)
  const unifiedApiAuth = createUnifiedApiAuth({
    pool: effectivePool,
    runInTenantTx: effectiveRunInTenantTx,
    authConfig: effectiveAuthConfig,
    fitJwksResolver: options.fitJwksOverride,
    environment: effectiveEnvironment,
    allowInsecureDevHeaderBypass: effectiveAllowDevHeaderBypass,
  });
  app.register(async (apiV1) => {
    const stage1StoreClass = options.rateLimitRedisClient
      ? createRedisRateLimitStoreClass(options.rateLimitRedisClient, {
          timeWindowMs: 60_000,
          environment: effectiveEnvironment,
        })
      : undefined;

    const stage2Store = options.rateLimitRedisClient
      ? createRedisRateLimitStore(options.rateLimitRedisClient, {
          timeWindowMs: 60_000,
          environment: effectiveEnvironment,
        })
      : createInMemoryRateLimitStore({ timeWindowMs: 60_000 });

    // Stage 1: Pre-authentication IP-only rate limiting on onRequest
    await apiV1.register(rateLimit, {
      global: true,
      hook: 'onRequest',
      timeWindow: 60_000,
      skipOnError: false,
      ...(stage1StoreClass ? { store: stage1StoreClass as any } : {}),
      keyGenerator: (req) => `api:ip:${req.ip}:${resolveStableRoutePattern(req)}`,
      max: 120,
      errorResponseBuilder: (_req, context) => {
        const err = new Error(
          `Too many API requests. Retry after ${Math.ceil(context.ttl / 1000)} seconds.`
        ) as Error & { statusCode?: number; code?: string };
        err.statusCode = 429;
        err.code = 'RATE_LIMITED';
        err.name = 'RATE_LIMITED';
        return err;
      },
    });

    // Authentication & Tenant/RBAC resolution
    apiV1.addHook('preHandler', unifiedApiAuth);

    // Stage 2: Post-authentication per-actor & per-tenant aggregate rate limiting
    apiV1.addHook('preHandler', createTenantActorRateLimitHook({ store: stage2Store }));

    apiV1.register(databaseHealthRoutes, { prefix: '/health' });
    apiV1.register(incidentRoutes, { prefix: '/incidents' });
    apiV1.register(investigationRoutes, { prefix: '/investigations' });
    apiV1.register(capaRoutes, { prefix: '/capas' });
    apiV1.register(evidenceRoutes, {
      environment: effectiveEnvironment,
      runInTenantTx: effectiveRunInTenantTx,
    });
    apiV1.register(approvalRoutes, {
      prefix: '/approvals',
      fitJwksResolver: options.fitJwksOverride,
    });
    apiV1.register(signatureRoutes, {
      prefix: '/signatures',
      fitJwksResolver: options.fitJwksOverride,
    });
    apiV1.register(aiRoutes, { prefix: '/ai' });
    apiV1.register(auditRoutes, { prefix: '/audit' });
    apiV1.register(analyticsRoutes, { prefix: '/analytics' });
    apiV1.register(organizationRoutes, { prefix: '/organization' });
    apiV1.register(userRoutes, { prefix: '/users' });
  }, { prefix: '/api/v1' });

  // Local static file serving for React Custom UI exploration
  const frontendBuildDir = path.resolve(__dirname, '..', 'static', 'frontend', 'build');

  app.get('/', async (req, reply) => {
    const indexPath = path.join(frontendBuildDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      reply.type('text/html').send(fs.readFileSync(indexPath, 'utf-8'));
    } else {
      reply.send({ service: 'audittrail-ai-remote-backend', version: '2.1.0', status: 'UP' });
    }
  });

  app.get('/bundle.js', async (req, reply) => {
    const bundlePath = path.join(frontendBuildDir, 'bundle.js');
    if (fs.existsSync(bundlePath)) {
      reply.type('application/javascript').send(fs.readFileSync(bundlePath, 'utf-8'));
    } else {
      reply.status(404).send({ error: 'bundle.js not found' });
    }
  });

  // Never expose source maps publicly
  // Centralized Secure Error Handler (Sanitizes stack traces & DB errors for compliance)
  app.setErrorHandler((error: unknown, req, reply) => {
    const errObj = error as { statusCode?: number; name?: string; code?: string; message?: string };
    const isRateLimitUnavailable = errObj?.code === 'RATE_LIMIT_STORE_UNAVAILABLE';
    const statusCode = isRateLimitUnavailable
      ? 503
      : typeof errObj?.statusCode === 'number'
        ? errObj.statusCode
        : 500;
    const errName = isRateLimitUnavailable
      ? 'RATE_LIMIT_STORE_UNAVAILABLE'
      : typeof errObj?.name === 'string' && errObj.name
        ? errObj.name
        : 'INTERNAL_SERVER_ERROR';
    const errMessage = isRateLimitUnavailable
      ? 'Distributed rate-limit store is unavailable'
      : error instanceof Error
        ? error.message
        : typeof errObj?.message === 'string'
          ? errObj.message
          : 'An unexpected internal error occurred';

    req.log.error(
      {
        errName,
        statusCode,
        errMessage: redactSensitiveData(errMessage),
        correlationId: req.correlationId,
      },
      'Request execution failed'
    );

    const hideInternalErrorDetails =
      effectiveEnvironment === 'production' || effectiveEnvironment === 'staging';

    reply.status(statusCode).send({
      statusCode,
      error:
        hideInternalErrorDetails && statusCode >= 500 && !isRateLimitUnavailable
          ? 'INTERNAL_SERVER_ERROR'
          : errName,
      message:
        hideInternalErrorDetails && statusCode >= 500 && !isRateLimitUnavailable
          ? 'An unexpected internal error occurred'
          : errMessage,
      correlationId: req.correlationId,
    });
  });

  return app;
}

export interface InitializeServerOptions extends BuildServerOptions {
  redisClientFactory?: (redisUrl: string) => ManagedRedisRateLimitClient;
}

export async function initializeServerWithConfig(
  cfg: AppConfig,
  options: InitializeServerOptions = {}
): Promise<{ server: FastifyInstance; redisClient?: ManagedRedisRateLimitClient }> {
  const logDiagnostic = cfg.environment === 'production' || cfg.environment === 'staging';
  validateProductionDeploymentConfig(cfg);
  if (logDiagnostic) {
    console.info(JSON.stringify({ event: 'CONFIG_VALIDATION_SUCCESS' }));
  }

  const { redisClientFactory = createNodeRedisRateLimitClient, ...buildOptions } = options;
  let managedClient: ManagedRedisRateLimitClient | undefined;
  let redisClient: RedisRateLimitClient | undefined = buildOptions.rateLimitRedisClient;

  if (!redisClient && cfg.rateLimitRedisUrl && cfg.rateLimitRedisUrl.trim().length > 0) {
    try {
      if (logDiagnostic) {
        console.info(JSON.stringify({ event: 'REDIS_CONNECT_BEGIN' }));
      }
      managedClient = redisClientFactory(cfg.rateLimitRedisUrl);
      if (managedClient.ping) {
        await managedClient.ping();
      }
      if (logDiagnostic) {
        console.info(JSON.stringify({ event: 'REDIS_PING_SUCCESS' }));
      }
      redisClient = managedClient;
    } catch {
      try {
        await managedClient?.close();
      } catch {
        // Ignore cleanup failure during startup abort
      }
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'Distributed Redis rate-limit client failed initialization',
        500
      );
    }
  }

  const server = buildServer({
    ...buildOptions,
    environmentOverride: buildOptions.environmentOverride ?? cfg.environment,
    rateLimitRedisClient: redisClient,
  });
  if (logDiagnostic) {
    console.info(JSON.stringify({ event: 'FASTIFY_INIT_SUCCESS' }));
  }

  return { server, redisClient: managedClient };
}

if (require.main === module) {
  console.info(JSON.stringify({ event: 'STARTUP_BEGIN' }));
  void initializeServerWithConfig(config)
    .then(({ server, redisClient }) => {
      const shutdown = async (signal: string) => {
        server.log.info(`Received ${signal}; shutting down gracefully`);
        try {
          await server.close();
          await redisClient?.close();
          await dbPool.end();
          process.exit(0);
        } catch (err) {
          server.log.error(err);
          process.exit(1);
        }
      };

      process.once('SIGTERM', () => void shutdown('SIGTERM'));
      process.once('SIGINT', () => void shutdown('SIGINT'));

      server.log.info({ event: 'HTTP_LISTEN_BEGIN' }, 'Starting HTTP listener');
      server.listen({ port: config.port, host: config.host }, (err, address) => {
        if (err) {
          server.log.error(err);
          process.exit(1);
        }
        server.log.info({ event: 'HTTP_LISTEN_SUCCESS' }, `AuditTrail AI Remote Backend listening on ${address}`);
      });
    })
    .catch((err) => {
      console.error(err instanceof Error ? redactSensitiveData(err.message) : 'Server startup failed');
      process.exit(1);
    });
}

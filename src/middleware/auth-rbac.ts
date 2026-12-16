import { FastifyReply, FastifyRequest } from 'fastify';
import { decodeProtectedHeader } from 'jose';
import { Pool } from 'pg';
import {
  AuthConfig,
  AuthContext,
  AuthContextService,
  AuthServiceError,
  TenantTransactionRunner,
  TokenService,
  logSecurityEvent,
  redactSensitiveData,
} from '../auth';
import { AppEnvironment, config } from '../config';
import { createForgeInvocationVerifier, FitJwksKeyResolver } from './fit-verifier';
import { dbPool, resolveTenantOrganization, withTenantTransaction } from './tenant-context';
import { isValidUuid } from './route-helpers';

declare module 'fastify' {
  interface FastifyRequest {
    authContext?: AuthContext;
  }
}

export const CANONICAL_TENANT_PERMISSIONS = [
  'user:read',
  'user:manage',
  'organization:read',
  'organization:manage',
  'evidence:read',
  'evidence:write',
  'incident:read',
  'incident:create',
  'incident:write',
  'incident:transition',
  'investigation:read',
  'investigation:write',
  'capa:read',
  'capa:write',
  'capa:approve',
  'capa:close',
  'approval:read',
  'approval:manage',
  'approval:reject',
  'signature:execute',
  'audit:read',
  'analytics:read',
  'analytics:generate',
  'ai:analyze',
  'ai:feedback',
] as const;

export const CANONICAL_SYSTEM_PERMISSIONS = [
  'PLATFORM_TENANT_ADMIN',
  'PLATFORM_SYSTEM_AUDIT',
] as const;

export type TenantPermission = (typeof CANONICAL_TENANT_PERMISSIONS)[number];
export type SystemPermission = (typeof CANONICAL_SYSTEM_PERMISSIONS)[number];
export type CanonicalPermission = TenantPermission | SystemPermission;

const TENANT_PERMISSION_SET = new Set<string>(CANONICAL_TENANT_PERMISSIONS);

export interface UnifiedAuthMiddlewareOptions {
  pool?: Pool;
  runInTenantTx?: TenantTransactionRunner;
  authConfig?: AuthConfig;
  fitJwksResolver?: FitJwksKeyResolver;
  environment?: AppEnvironment;
  allowInsecureDevHeaderBypass?: boolean;
  authContextService?: AuthContextService;
}

function safeExtractJwtAlg(token: string): string | undefined {
  try {
    const header = decodeProtectedHeader(token);
    return typeof header.alg === 'string' ? header.alg : undefined;
  } catch {
    return undefined;
  }
}

export function createUnifiedApiAuth(options: UnifiedAuthMiddlewareOptions = {}) {
  const pool = options.pool ?? dbPool;
  const runInTenantTx: TenantTransactionRunner =
    options.runInTenantTx ?? ((orgId, callback) => withTenantTransaction(orgId, callback, pool));
  const effectiveEnvironment = options.environment ?? config.environment;
  const authCfg = options.authConfig ?? config.auth;
  const allowDevBypass =
    (options.allowInsecureDevHeaderBypass ?? config.allowInsecureDevHeaderBypass) === true &&
    (effectiveEnvironment === 'development' || effectiveEnvironment === 'test');

  const fitVerifier = createForgeInvocationVerifier({
    jwksResolver: options.fitJwksResolver,
    environment: effectiveEnvironment,
    allowInsecureDevHeaderBypass: allowDevBypass,
  });

  const authContextService =
    options.authContextService ?? new AuthContextService(pool, runInTenantTx);

  let tokenService: TokenService | null = null;
  if (authCfg.standaloneAuthEnabled && authCfg.jwtSecret && authCfg.jwtSecret.trim().length >= 32) {
    tokenService = new TokenService({
      jwtSecret: authCfg.jwtSecret,
      jwtIssuer: authCfg.jwtIssuer,
      jwtAudience: authCfg.jwtAudience,
      accessTokenTtlSeconds: authCfg.accessTokenTtlSeconds,
      refreshTokenTtlSeconds: authCfg.refreshTokenTtlSeconds,
    });
  }

  return async function authenticateUnifiedRequest(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const authHeader = req.headers.authorization;
    const rawTenantHeader = req.headers['x-tenant-id'];

    // Path 0: Explicit opt-in dev/test header bypass only when no Authorization header is present
    if (
      allowDevBypass &&
      !authHeader &&
      typeof rawTenantHeader === 'string' &&
      rawTenantHeader.trim().length > 0
    ) {
      await fitVerifier(req, reply);
      if (reply.sent) {
        return;
      }

      const rawUserHeader = req.headers['x-user-id'];
      const actorCandidate = typeof rawUserHeader === 'string' ? rawUserHeader.trim() : '';
      const orgCandidate = req.tenantOrganizationId;
      if (!isValidUuid(orgCandidate) || !isValidUuid(actorCandidate)) {
        reply.status(401).send({
          statusCode: 401,
          error: 'UNAUTHENTICATED',
          message: 'Valid tenant and actor identifiers are required',
        });
        return;
      }

      try {
        req.authContext = await authContextService.resolveAuthenticatedContext({
          organizationId: orgCandidate,
          actorId: actorCandidate,
          authMethod: 'FORGE',
        });
      } catch (err) {
        if (err instanceof AuthServiceError) {
          reply.status(err.statusCode).send({
            statusCode: err.statusCode,
            error: err.code,
            message: err.statusCode >= 500 ? 'Authentication failed' : err.message,
          });
          return;
        }
        reply.status(500).send({
          statusCode: 500,
          error: 'INTERNAL_SERVER_ERROR',
          message: 'An unexpected authentication error occurred',
        });
      }
      return;
    }

    if (!authHeader?.startsWith('Bearer ')) {
      reply.status(401).send({
        statusCode: 401,
        error: 'UNAUTHORIZED',
        message: 'Missing or malformed Authorization header with Bearer token',
      });
      return;
    }

    const token = authHeader.substring(7).trim();
    const alg = safeExtractJwtAlg(token);

    // Path 1: Standalone / 3LO Access JWT (HS256 signed by TokenService)
    if (alg === 'HS256' && tokenService !== null) {
      try {
        const claims = await tokenService.verifyAccessToken(token);
        const context = await authContextService.resolveAuthenticatedContext({
          organizationId: claims.orgId,
          actorId: claims.sub,
          authMethod: claims.authMethod,
          sessionId: claims.sid,
        });

        req.tenantOrganizationId = context.organizationId;
        req.authContext = context;
        return;
      } catch (err) {
        if (err instanceof AuthServiceError) {
          reply.status(err.statusCode).send({
            statusCode: err.statusCode,
            error: err.code,
            message:
              err.statusCode >= 500 ? 'Authentication verification unavailable' : err.message,
          });
          return;
        }
        req.log.warn(
          {
            event: 'ACCESS_JWT_VERIFICATION_FAILED',
            errName: (err as Error)?.name || 'Error',
            errMessage: redactSensitiveData((err as Error)?.message || 'Verification failed'),
            correlationId: req.correlationId,
          },
          'Standalone access token verification failed'
        );
        reply.status(401).send({
          statusCode: 401,
          error: 'INVALID_TOKEN',
          message: 'Access token verification failed',
        });
        return;
      }
    }

    // Path 2: Atlassian Forge Invocation Token (FIT RS256)
    await fitVerifier(req, reply);
    if (reply.sent) {
      return;
    }

    await resolveTenantOrganization(req, reply, pool);
    if (reply.sent) {
      return;
    }

    const orgId = req.tenantOrganizationId;
    const forgeCtx = req.forgeContext;
    if (!orgId || !forgeCtx) {
      reply.status(401).send({
        statusCode: 401,
        error: 'UNAUTHENTICATED',
        message: 'Tenant authentication context could not be resolved',
      });
      return;
    }

    if (forgeCtx.isAppInvocation || !forgeCtx.accountId) {
      reply.status(401).send({
        statusCode: 401,
        error: 'USER_IDENTITY_REQUIRED',
        message: 'Authenticated Atlassian user principal is required for this endpoint',
      });
      return;
    }

    try {
      req.authContext = await authContextService.resolveForgeContext(forgeCtx, orgId);
    } catch (err) {
      if (err instanceof AuthServiceError) {
        logSecurityEvent(req.log, {
          eventType: 'FORGE_USER_CONTEXT_DENIED',
          outcome: 'FAILURE',
          authMethod: 'FORGE',
          organizationId: orgId,
          correlationId: req.correlationId,
          reason: err.code,
        });
        reply.status(err.statusCode).send({
          statusCode: err.statusCode,
          error: err.code,
          message:
            err.statusCode >= 500 ? 'Unable to resolve Forge user context' : err.message,
        });
        return;
      }
      req.log.error(
        {
          event: 'FORGE_USER_RESOLUTION_ERROR',
          errName: (err as Error)?.name || 'Error',
          errMessage: redactSensitiveData((err as Error)?.message || 'Resolution failed'),
          correlationId: req.correlationId,
        },
        'Failed to resolve Forge user context'
      );
      reply.status(500).send({
        statusCode: 500,
        error: 'INTERNAL_SERVER_ERROR',
        message: 'Unable to resolve Forge authentication context',
      });
    }
  };
}

export function requirePermission(permission: TenantPermission) {
  return requireAnyPermission(permission);
}

export function requireAnyPermission(...allowedPermissions: readonly CanonicalPermission[]) {
  if (allowedPermissions.length === 0) {
    throw new Error('requireAnyPermission requires at least one permission');
  }

  return async function enforcePermissions(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    const authCtx = req.authContext;
    if (!authCtx || !isValidUuid(authCtx.actorId) || !isValidUuid(authCtx.organizationId)) {
      reply.status(401).send({
        statusCode: 401,
        error: 'UNAUTHENTICATED',
        message: 'Authenticated user context is required',
      });
      return;
    }

    if (req.tenantOrganizationId && req.tenantOrganizationId !== authCtx.organizationId) {
      reply.status(403).send({
        statusCode: 403,
        error: 'TENANT_CONTEXT_MISMATCH',
        message: 'Authenticated organization context mismatch',
      });
      return;
    }

    const grantedSet = new Set(authCtx.permissions);
    const hasGrant = allowedPermissions.some((perm) => {
      if (!TENANT_PERMISSION_SET.has(perm)) {
        // Tenant roles can never satisfy SYSTEM permissions; require explicit match only if granted explicitly outside tenant scope
        return grantedSet.has(perm) && authCtx.roles.includes('PLATFORM_OPERATOR');
      }
      return grantedSet.has(perm);
    });

    if (!hasGrant) {
      logSecurityEvent(req.log, {
        eventType: 'RBAC_PERMISSION_DENIED',
        outcome: 'FAILURE',
        authMethod: authCtx.authMethod,
        organizationId: authCtx.organizationId,
        actorId: authCtx.actorId,
        correlationId: req.correlationId,
        metadata: {
          requiredAny: allowedPermissions,
          route: req.routeOptions?.url || req.url,
        },
      });
      reply.status(403).send({
        statusCode: 403,
        error: 'INSUFFICIENT_PERMISSIONS',
        message: 'You do not have the required permission to perform this action',
      });
    }
  };
}

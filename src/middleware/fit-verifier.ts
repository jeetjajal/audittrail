import { FastifyRequest, FastifyReply } from 'fastify';
import { createRemoteJWKSet, jwtVerify, JWTVerifyOptions } from 'jose';
import { redactSensitiveData } from '../auth';
import { AppEnvironment, config } from '../config';

// Official FIT remote key set cache
const FIT_JWKS = createRemoteJWKSet(new URL(config.forgeJwksUrl), {
  cooldownDuration: 30000,
  cacheMaxAge: 600000, // 10 minutes
});

export interface AuthenticatedForgeContext {
  installationId: string;
  cloudId?: string;
  appId: string;
  accountId?: string;
  isAppInvocation: boolean;
}

declare module 'fastify' {
  interface FastifyRequest {
    forgeContext?: AuthenticatedForgeContext;
    tenantOrganizationId?: string;
    correlationId: string;
  }
}

export type FitJwksKeyResolver = Parameters<typeof jwtVerify>[1];

export interface ForgeVerifierOptions {
  jwksResolver?: FitJwksKeyResolver;
  environment?: AppEnvironment;
  allowInsecureDevHeaderBypass?: boolean;
}

/**
 * Factory creating Forge Invocation Token (FIT) verification middleware.
 * Defaults to strict production verification without any client header trust.
 * Header bypass is permitted ONLY when allowInsecureDevHeaderBypass is explicitly
 * true AND the effective environment is 'development' or 'test'.
 */
export function createForgeInvocationVerifier(options: ForgeVerifierOptions = {}) {
  const jwksResolver = options.jwksResolver ?? FIT_JWKS;
  const effectiveEnvironment = options.environment ?? config.environment;
  const allowDevBypass =
    (options.allowInsecureDevHeaderBypass ?? config.allowInsecureDevHeaderBypass) === true &&
    (effectiveEnvironment === 'development' || effectiveEnvironment === 'test');

  return async function verifyForgeInvocationTokenWithResolver(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    // Explicit opt-in development/test bypass only (never active by default; never active in staging/production)
    const rawTenantHeader = req.headers['x-tenant-id'];
    if (allowDevBypass && typeof rawTenantHeader === 'string' && rawTenantHeader.trim().length > 0) {
      const rawUserHeader = req.headers['x-user-id'];
      req.tenantOrganizationId = rawTenantHeader.trim();
      req.forgeContext = {
        installationId: 'test-installation',
        appId: config.forgeAppId,
        isAppInvocation: true,
        accountId:
          typeof rawUserHeader === 'string' && rawUserHeader.trim().length > 0
            ? rawUserHeader.trim()
            : undefined,
      };
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      reply.status(401).send({
        statusCode: 401,
        error: 'UNAUTHORIZED',
        message: 'Missing or malformed Authorization header with Bearer token',
      });
      return;
    }

    const token = authHeader.substring(7);

    const verifyOptions: JWTVerifyOptions = {
      algorithms: ['RS256'],
      issuer: 'forge/invocation-token', // Official Atlassian FIT issuer
      audience: config.forgeAppAri,    // Expected App ARI
    };

    try {
      const { payload } = await jwtVerify(token, jwksResolver, verifyOptions);

      // Extract official FIT claims
      const appId = (payload.app as { id?: string })?.id;
      if (appId !== config.forgeAppId) {
        reply.status(403).send({
          statusCode: 403,
          error: 'FORBIDDEN_APP_MISMATCH',
          message: 'Invocation token was issued for an unauthorized application ID',
        });
        return;
      }

      const installationId = (payload.installation as { id?: string })?.id;
      if (!installationId) {
        reply.status(401).send({
          statusCode: 401,
          error: 'INVALID_INSTALLATION_CONTEXT',
          message: 'Missing installation identity in invocation token',
        });
        return;
      }

      const context = payload.context as { cloudId?: string } | undefined;
      const principal = payload.principal as { accountId?: string } | undefined;

      req.forgeContext = {
        installationId,
        cloudId: context?.cloudId,
        appId,
        accountId: principal?.accountId,
        isAppInvocation: !principal?.accountId,
      };
    } catch (err) {
      const safeErr = err as {
        name?: string;
        code?: string;
        claim?: string;
        reason?: string;
        message?: string;
      };
      req.log.warn(
        {
          event: 'FIT_VERIFICATION_FAILED',
          errName: safeErr.name || 'Error',
          errCode: safeErr.code || 'FIT_VERIFY_ERROR',
          claim: safeErr.claim,
          reason: safeErr.reason,
          errMessage: redactSensitiveData(safeErr.message || 'Verification failed'),
          correlationId: req.correlationId,
        },
        'FIT verification failed'
      );
      reply.status(401).send({
        statusCode: 401,
        error: 'INVALID_FORGE_INVOCATION_TOKEN',
        message: 'Cryptographic signature verification or claim validation failed',
      });
    }
  };
}

/**
 * Validates Forge Invocation Token (FIT) per official Atlassian Remote documentation
 * Resolves Defect AUD-05
 */
export const verifyForgeInvocationToken = createForgeInvocationVerifier();

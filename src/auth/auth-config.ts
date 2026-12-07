import { z } from 'zod';
import { AuthServiceError } from './types';

export type EmailProviderType = 'mock' | 'resend';

export interface Argon2Params {
  memoryCostKiB: number;
  timeCost: number;
  parallelism: number;
}

export interface AtlassianOAuthConfig {
  enabled: boolean;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  scopes: string[];
  pkceEncryptionKey?: string;
}

export interface AuthEmailConfig {
  provider: EmailProviderType;
  resendApiKey?: string;
  fromAddress: string;
  frontendBaseUrl: string;
}

export interface AuthConfig {
  standaloneAuthEnabled: boolean;
  jwtSecret?: string;
  jwtIssuer: string;
  jwtAudience: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  argon2: Argon2Params;
  atlassianOAuth: AtlassianOAuthConfig;
  email: AuthEmailConfig;
  allowedFrontendOrigins: string[];
}

const PLACEHOLDER_SECRETS = new Set([
  '',
  'replace-with-32-plus-char-random-secret',
  'your-jwt-secret',
  'your-atlassian-oauth-client-id',
  'your-atlassian-oauth-client-secret',
  'your-resend-api-key',
  'your-pkce-encryption-key',
]);

function isUsableSecret(value: string | undefined, minLength: number = 1): boolean {
  if (!value) {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length < minLength) {
    return false;
  }
  return !PLACEHOLDER_SECRETS.has(trimmed);
}

function parseIntEnv(raw: string | undefined, fallback: number, fieldName: string): number {
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `Configuration field ${fieldName} must be a valid integer`,
      500
    );
  }
  return parsed;
}

export function buildAuthConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AuthConfig {
  const emailProviderRaw = (env.EMAIL_PROVIDER || 'mock').trim().toLowerCase();
  const emailProvider: EmailProviderType = emailProviderRaw === 'resend' ? 'resend' : 'mock';

  if (env.EMAIL_PROVIDER && emailProviderRaw !== 'mock' && emailProviderRaw !== 'resend') {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      'Configuration field EMAIL_PROVIDER must be either "mock" or "resend"',
      500
    );
  }

  const scopesRaw = env.ATLASSIAN_OAUTH_SCOPES || 'read:jira-user read:jira-work offline_access';
  const originsRaw = env.AUTH_ALLOWED_ORIGINS || 'http://localhost:3000,http://localhost:3001';

  return {
    standaloneAuthEnabled: env.AUTH_STANDALONE_ENABLED === 'true',
    jwtSecret: env.AUTH_JWT_SECRET,
    jwtIssuer: env.AUTH_JWT_ISSUER || 'audittrail-ai',
    jwtAudience: env.AUTH_JWT_AUDIENCE || 'audittrail-ai-api',
    accessTokenTtlSeconds: parseIntEnv(
      env.AUTH_ACCESS_TOKEN_TTL_SECONDS,
      900,
      'AUTH_ACCESS_TOKEN_TTL_SECONDS'
    ),
    refreshTokenTtlSeconds: parseIntEnv(
      env.AUTH_REFRESH_TOKEN_TTL_SECONDS,
      604800,
      'AUTH_REFRESH_TOKEN_TTL_SECONDS'
    ),
    argon2: {
      memoryCostKiB: parseIntEnv(env.AUTH_ARGON2_MEMORY_KIB, 19456, 'AUTH_ARGON2_MEMORY_KIB'),
      timeCost: parseIntEnv(env.AUTH_ARGON2_TIME_COST, 2, 'AUTH_ARGON2_TIME_COST'),
      parallelism: parseIntEnv(env.AUTH_ARGON2_PARALLELISM, 1, 'AUTH_ARGON2_PARALLELISM'),
    },
    atlassianOAuth: {
      enabled: env.ATLASSIAN_OAUTH_ENABLED === 'true',
      clientId: env.ATLASSIAN_OAUTH_CLIENT_ID,
      clientSecret: env.ATLASSIAN_OAUTH_CLIENT_SECRET,
      redirectUri: env.ATLASSIAN_OAUTH_REDIRECT_URI,
      scopes: scopesRaw
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
      pkceEncryptionKey: env.AUTH_PKCE_ENCRYPTION_KEY,
    },
    email: {
      provider: emailProvider,
      resendApiKey: env.RESEND_API_KEY,
      fromAddress: env.EMAIL_FROM_ADDRESS || 'no-reply@audittrail.ai',
      frontendBaseUrl: env.AUTH_FRONTEND_BASE_URL || 'http://localhost:3001',
    },
    allowedFrontendOrigins: originsRaw
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  };
}

const baseAuthSchema = z.object({
  standaloneAuthEnabled: z.boolean(),
  jwtIssuer: z.string().min(1, 'jwtIssuer must not be empty'),
  jwtAudience: z.string().min(1, 'jwtAudience must not be empty'),
  accessTokenTtlSeconds: z.number().int().min(60).max(86400),
  refreshTokenTtlSeconds: z.number().int().min(300).max(7776000),
  argon2: z.object({
    memoryCostKiB: z.number().int().min(4096).max(1048576),
    timeCost: z.number().int().min(1).max(20),
    parallelism: z.number().int().min(1).max(16),
  }),
  atlassianOAuth: z.object({
    enabled: z.boolean(),
    scopes: z.array(z.string().min(1)),
  }),
  email: z.object({
    provider: z.enum(['mock', 'resend']),
    fromAddress: z.string().email('EMAIL_FROM_ADDRESS must be a valid email address'),
    frontendBaseUrl: z.string().url('AUTH_FRONTEND_BASE_URL must be a valid URL'),
  }),
  allowedFrontendOrigins: z.array(z.string().url('AUTH_ALLOWED_ORIGINS entries must be valid URLs')),
});

/**
 * Validates authentication configuration fail-closed only for enabled features.
 * When standalone email/password, Atlassian 3LO, and Resend are disabled, existing
 * Forge-only startup succeeds cleanly without standalone secrets configured.
 * Never includes secret values in thrown error messages.
 */
export function validateAuthConfig(authConfig: AuthConfig): void {
  const parsed = baseAuthSchema.safeParse(authConfig);
  if (!parsed.success) {
    const fieldNames = parsed.error.issues.map((issue) => issue.path.join('.') || 'authConfig');
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `Invalid authentication configuration fields: ${fieldNames.join(', ')}`,
      500
    );
  }

  if (authConfig.refreshTokenTtlSeconds <= authConfig.accessTokenTtlSeconds) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      'AUTH_REFRESH_TOKEN_TTL_SECONDS must be greater than AUTH_ACCESS_TOKEN_TTL_SECONDS',
      500
    );
  }

  if (authConfig.standaloneAuthEnabled || authConfig.atlassianOAuth.enabled) {
    if (!isUsableSecret(authConfig.jwtSecret, 32)) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'AUTH_JWT_SECRET must be configured with at least 32 characters when dual authentication is enabled',
        500
      );
    }
  }

  if (authConfig.atlassianOAuth.enabled) {
    if (
      !isUsableSecret(authConfig.atlassianOAuth.clientId, 4) ||
      !isUsableSecret(authConfig.atlassianOAuth.clientSecret, 8) ||
      !authConfig.atlassianOAuth.redirectUri
    ) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'Atlassian OAuth client credentials and redirect URI are required when ATLASSIAN_OAUTH_ENABLED=true',
        500
      );
    }

    const uriCheck = z.string().url().safeParse(authConfig.atlassianOAuth.redirectUri);
    if (!uriCheck.success) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'ATLASSIAN_OAUTH_REDIRECT_URI must be a valid URL',
        500
      );
    }
  }

  if (authConfig.email.provider === 'resend' && !isUsableSecret(authConfig.email.resendApiKey, 8)) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      'RESEND_API_KEY is required when EMAIL_PROVIDER=resend',
      500
    );
  }
}

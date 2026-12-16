import { z } from 'zod';
import { decodeOutboxKeyMaterial, parsePreviousOutboxKeys } from './outbox-crypto';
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
  requestTimeoutMs: number;
}

export interface AuthOutboxConfig {
  workerEnabled: boolean;
  encryptionKey?: string;
  encryptionKeyId: string;
  previousEncryptionKeys: Record<string, string>;
  pollIntervalMs: number;
  batchSize: number;
  maxConcurrency: number;
  maxAttempts: number;
  staleAfterSeconds: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export interface AuthLockoutConfig {
  maxFailedAttempts: number;
  baseLockoutMinutes: number;
  maxLockoutMinutes: number;
}

export interface AuthRateLimitsConfig {
  windowMs: number;
  registerMax: number;
  loginMax: number;
  verifyEmailMax: number;
  refreshMax: number;
  forgotPasswordMax: number;
  resetPasswordMax: number;
  logoutMax: number;
}

export interface AuthConfig {
  standaloneAuthEnabled: boolean;
  jwtSecret?: string;
  jwtIssuer: string;
  jwtAudience: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  verificationTokenTtlSeconds: number;
  resetTokenTtlSeconds: number;
  argon2: Argon2Params;
  lockout: AuthLockoutConfig;
  rateLimits: AuthRateLimitsConfig;
  atlassianOAuth: AtlassianOAuthConfig;
  email: AuthEmailConfig;
  outbox: AuthOutboxConfig;
  allowedFrontendOrigins: string[];
}

const PLACEHOLDER_SECRETS = new Set([
  '',
  'replace-with-32-plus-char-random-secret',
  'replace-with-32-byte-base64-or-64-hex-encryption-key',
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
    verificationTokenTtlSeconds: parseIntEnv(
      env.AUTH_VERIFICATION_TOKEN_TTL_SECONDS,
      3600,
      'AUTH_VERIFICATION_TOKEN_TTL_SECONDS'
    ),
    resetTokenTtlSeconds: parseIntEnv(
      env.AUTH_RESET_TOKEN_TTL_SECONDS,
      900,
      'AUTH_RESET_TOKEN_TTL_SECONDS'
    ),
    argon2: {
      memoryCostKiB: parseIntEnv(env.AUTH_ARGON2_MEMORY_KIB, 19456, 'AUTH_ARGON2_MEMORY_KIB'),
      timeCost: parseIntEnv(env.AUTH_ARGON2_TIME_COST, 2, 'AUTH_ARGON2_TIME_COST'),
      parallelism: parseIntEnv(env.AUTH_ARGON2_PARALLELISM, 1, 'AUTH_ARGON2_PARALLELISM'),
    },
    lockout: {
      maxFailedAttempts: parseIntEnv(
        env.AUTH_LOCKOUT_MAX_ATTEMPTS,
        5,
        'AUTH_LOCKOUT_MAX_ATTEMPTS'
      ),
      baseLockoutMinutes: parseIntEnv(
        env.AUTH_LOCKOUT_BASE_MINUTES,
        15,
        'AUTH_LOCKOUT_BASE_MINUTES'
      ),
      maxLockoutMinutes: parseIntEnv(
        env.AUTH_LOCKOUT_MAX_MINUTES,
        60,
        'AUTH_LOCKOUT_MAX_MINUTES'
      ),
    },
    rateLimits: {
      windowMs: parseIntEnv(env.AUTH_RATE_LIMIT_WINDOW_MS, 900000, 'AUTH_RATE_LIMIT_WINDOW_MS'),
      registerMax: parseIntEnv(env.AUTH_RATE_LIMIT_REGISTER_MAX, 5, 'AUTH_RATE_LIMIT_REGISTER_MAX'),
      loginMax: parseIntEnv(env.AUTH_RATE_LIMIT_LOGIN_MAX, 10, 'AUTH_RATE_LIMIT_LOGIN_MAX'),
      verifyEmailMax: parseIntEnv(
        env.AUTH_RATE_LIMIT_VERIFY_EMAIL_MAX,
        10,
        'AUTH_RATE_LIMIT_VERIFY_EMAIL_MAX'
      ),
      refreshMax: parseIntEnv(env.AUTH_RATE_LIMIT_REFRESH_MAX, 30, 'AUTH_RATE_LIMIT_REFRESH_MAX'),
      forgotPasswordMax: parseIntEnv(
        env.AUTH_RATE_LIMIT_FORGOT_PASSWORD_MAX,
        5,
        'AUTH_RATE_LIMIT_FORGOT_PASSWORD_MAX'
      ),
      resetPasswordMax: parseIntEnv(
        env.AUTH_RATE_LIMIT_RESET_PASSWORD_MAX,
        5,
        'AUTH_RATE_LIMIT_RESET_PASSWORD_MAX'
      ),
      logoutMax: parseIntEnv(env.AUTH_RATE_LIMIT_LOGOUT_MAX, 20, 'AUTH_RATE_LIMIT_LOGOUT_MAX'),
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
      requestTimeoutMs: parseIntEnv(env.EMAIL_PROVIDER_TIMEOUT_MS, 10000, 'EMAIL_PROVIDER_TIMEOUT_MS'),
    },
    outbox: {
      workerEnabled: env.EMAIL_OUTBOX_WORKER_ENABLED === 'true',
      encryptionKey: env.AUTH_OUTBOX_ENCRYPTION_KEY,
      encryptionKeyId: env.AUTH_OUTBOX_ENCRYPTION_KEY_ID || 'v1-primary',
      previousEncryptionKeys: parsePreviousOutboxKeys(env.AUTH_OUTBOX_PREVIOUS_KEYS),
      pollIntervalMs: parseIntEnv(
        env.EMAIL_OUTBOX_POLL_INTERVAL_MS,
        5000,
        'EMAIL_OUTBOX_POLL_INTERVAL_MS'
      ),
      batchSize: parseIntEnv(env.EMAIL_OUTBOX_BATCH_SIZE, 10, 'EMAIL_OUTBOX_BATCH_SIZE'),
      maxConcurrency: parseIntEnv(
        env.EMAIL_OUTBOX_MAX_CONCURRENCY,
        3,
        'EMAIL_OUTBOX_MAX_CONCURRENCY'
      ),
      maxAttempts: parseIntEnv(env.EMAIL_OUTBOX_MAX_ATTEMPTS, 5, 'EMAIL_OUTBOX_MAX_ATTEMPTS'),
      staleAfterSeconds: parseIntEnv(
        env.EMAIL_OUTBOX_STALE_AFTER_SECONDS,
        120,
        'EMAIL_OUTBOX_STALE_AFTER_SECONDS'
      ),
      baseBackoffMs: parseIntEnv(
        env.EMAIL_OUTBOX_BASE_BACKOFF_MS,
        5000,
        'EMAIL_OUTBOX_BASE_BACKOFF_MS'
      ),
      maxBackoffMs: parseIntEnv(
        env.EMAIL_OUTBOX_MAX_BACKOFF_MS,
        300000,
        'EMAIL_OUTBOX_MAX_BACKOFF_MS'
      ),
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
  verificationTokenTtlSeconds: z.number().int().min(300).max(86400),
  resetTokenTtlSeconds: z.number().int().min(300).max(7200),
  argon2: z.object({
    memoryCostKiB: z.number().int().min(4096).max(1048576),
    timeCost: z.number().int().min(1).max(20),
    parallelism: z.number().int().min(1).max(16),
  }),
  lockout: z.object({
    maxFailedAttempts: z.number().int().min(3).max(20),
    baseLockoutMinutes: z.number().int().min(1).max(1440),
    maxLockoutMinutes: z.number().int().min(1).max(1440),
  }),
  rateLimits: z.object({
    windowMs: z.number().int().min(1000).max(86400000),
    registerMax: z.number().int().min(1).max(1000),
    loginMax: z.number().int().min(1).max(1000),
    verifyEmailMax: z.number().int().min(1).max(1000),
    refreshMax: z.number().int().min(1).max(5000),
    forgotPasswordMax: z.number().int().min(1).max(1000),
    resetPasswordMax: z.number().int().min(1).max(1000),
    logoutMax: z.number().int().min(1).max(1000),
  }),
  atlassianOAuth: z.object({
    enabled: z.boolean(),
    scopes: z.array(z.string().min(1)),
  }),
  email: z.object({
    provider: z.enum(['mock', 'resend']),
    fromAddress: z.string().email('EMAIL_FROM_ADDRESS must be a valid email address'),
    frontendBaseUrl: z.string().url('AUTH_FRONTEND_BASE_URL must be a valid URL'),
    requestTimeoutMs: z.number().int().min(1000).max(60000),
  }),
  outbox: z.object({
    workerEnabled: z.boolean(),
    encryptionKeyId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, 'Invalid encryption key ID'),
    pollIntervalMs: z.number().int().min(50).max(3600000),
    batchSize: z.number().int().min(1).max(100),
    maxConcurrency: z.number().int().min(1).max(20),
    maxAttempts: z.number().int().min(1).max(20),
    staleAfterSeconds: z.number().int().min(30).max(86400),
    baseBackoffMs: z.number().int().min(50).max(300000),
    maxBackoffMs: z.number().int().min(100).max(3600000),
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

  if (authConfig.outbox.maxBackoffMs < authConfig.outbox.baseBackoffMs) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      'EMAIL_OUTBOX_MAX_BACKOFF_MS must be >= EMAIL_OUTBOX_BASE_BACKOFF_MS',
      500
    );
  }

  if (
    authConfig.outbox.workerEnabled &&
    authConfig.outbox.staleAfterSeconds * 1000 <= authConfig.email.requestTimeoutMs
  ) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      'EMAIL_OUTBOX_STALE_AFTER_SECONDS * 1000 must exceed EMAIL_PROVIDER_TIMEOUT_MS to prevent duplicate reclaim during in-flight delivery',
      500
    );
  }

  if (authConfig.outbox.workerEnabled) {
    if (!authConfig.outbox.encryptionKey || !isUsableSecret(authConfig.outbox.encryptionKey, 32)) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'AUTH_OUTBOX_ENCRYPTION_KEY must be configured with valid 32-byte key material when EMAIL_OUTBOX_WORKER_ENABLED=true',
        500
      );
    }
    decodeOutboxKeyMaterial(authConfig.outbox.encryptionKey, 'AUTH_OUTBOX_ENCRYPTION_KEY');
    for (const [kid, keyVal] of Object.entries(authConfig.outbox.previousEncryptionKeys)) {
      if (kid === authConfig.outbox.encryptionKeyId) {
        throw new AuthServiceError(
          'AUTH_CONFIG_INVALID',
          'AUTH_OUTBOX_PREVIOUS_KEYS cannot duplicate active AUTH_OUTBOX_ENCRYPTION_KEY_ID',
          500
        );
      }
      decodeOutboxKeyMaterial(keyVal, `AUTH_OUTBOX_PREVIOUS_KEYS.${kid}`);
    }
  }
}

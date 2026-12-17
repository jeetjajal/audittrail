import dotenv from 'dotenv';
import { AuthConfig, buildAuthConfigFromEnv, validateAuthConfig } from './auth/auth-config';
import { AuthServiceError } from './auth/types';
import { validateDistributedRateLimitConfig } from './middleware/redis-rate-limit';

dotenv.config();

export type AppEnvironment = 'development' | 'staging' | 'production' | 'test';

const VALID_ENVIRONMENTS = new Set<AppEnvironment>(['development', 'staging', 'production', 'test']);

export function resolveEnvironment(rawEnv: string | undefined = process.env.NODE_ENV): AppEnvironment {
  if (!rawEnv || rawEnv.trim() === '') {
    return 'development';
  }
  const normalized = rawEnv.trim().toLowerCase() as AppEnvironment;
  if (!VALID_ENVIRONMENTS.has(normalized)) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `Unsupported NODE_ENV value '${rawEnv.trim()}'; expected development, test, staging, or production`,
      500
    );
  }
  return normalized;
}

export function validateRuntimeSecurityConfig(
  environment: AppEnvironment,
  allowInsecureDevHeaderBypass: boolean
): void {
  if (!VALID_ENVIRONMENTS.has(environment)) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      'Application environment must be one of development, test, staging, or production',
      500
    );
  }

  if (allowInsecureDevHeaderBypass && environment !== 'development' && environment !== 'test') {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `ALLOW_INSECURE_DEV_HEADER_BYPASS=true is forbidden in '${environment}' environment`,
      500
    );
  }
}

export interface AppConfig {
  port: number;
  host: string;
  trustProxy: boolean;
  databaseUrl: string;
  forgeAppId: string;
  forgeAppAri: string;
  forgeJwksUrl: string;
  vertexAiProjectId?: string;
  vertexAiLocation: string;
  // Unified S3-Compatible Storage (Backblaze B2 primary, AWS S3 backward-compatible)
  s3Endpoint?: string;
  s3Region: string;
  s3Bucket: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  // Legacy aliases retained for backward compatibility
  s3WormBucket: string;
  awsRegion: string;
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  s3ObjectLockEnabled: boolean;
  s3ObjectLockMode: 'GOVERNANCE' | 'COMPLIANCE';
  s3RetentionYears: number;
  maxEvidenceFileSizeBytes: number;
  presignedUploadExpirySeconds: number;
  presignedDownloadExpirySeconds: number;
  environment: AppEnvironment;
  allowInsecureDevHeaderBypass: boolean;
  rateLimitRedisUrl?: string;
  requireDistributedRateLimit: boolean;
  auth: AuthConfig;
}

const FORBIDDEN_RUNTIME_DB_ROLES = new Set([
  'postgres',
  'audittrail_staging_user',
  'audittrailstaging_oseh_user',
  'audittrail_readonly_auditor',
  'audittrail_tenant_lookup_owner',
  'audittrail_outbox_router',
]);

/**
 * Validates DATABASE_URL at startup for staging/production without logging credentials.
 * Note: Server-side role attributes (NOSUPERUSER/NOBYPASSRLS) require live DB inspection.
 */
export function validateDatabaseUrlConfig(environment: AppEnvironment, databaseUrl: string): void {
  if (environment !== 'production' && environment !== 'staging') {
    return;
  }

  if (!databaseUrl || databaseUrl.trim().length === 0) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `DATABASE_URL must be explicitly configured in '${environment}' environment`,
      500
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `DATABASE_URL must be a valid PostgreSQL connection URI in '${environment}' environment`,
      500
    );
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `DATABASE_URL must use postgres:// or postgresql:// in '${environment}' environment`,
      500
    );
  }

  const dbName = parsed.pathname.replace(/^\/+/, '').toLowerCase();
  const username = decodeURIComponent(parsed.username || '').toLowerCase();

  if (!dbName || dbName === 'audittrail_dev' || dbName.endsWith('_dev') || dbName === 'audittrail_test_disposable') {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `DATABASE_URL cannot target '${dbName || 'empty'}' in '${environment}' environment`,
      500
    );
  }

  if (!username || FORBIDDEN_RUNTIME_DB_ROLES.has(username)) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `DATABASE_URL must use an unprivileged application role in '${environment}' environment`,
      500
    );
  }

  if (environment === 'staging') {
    if (dbName !== 'audittrail_staging') {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        "DATABASE_URL must target 'audittrail_staging' in 'staging' environment",
        500
      );
    }
    if (username !== 'audittrail_app') {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        "DATABASE_URL must use role 'audittrail_app' in 'staging' environment",
        500
      );
    }
  }
}

export function validateProductionDeploymentConfig(cfg: AppConfig): void {
  validateRuntimeSecurityConfig(cfg.environment, cfg.allowInsecureDevHeaderBypass);
  validateAuthConfig(cfg.auth);
  validateDistributedRateLimitConfig(
    cfg.environment,
    cfg.rateLimitRedisUrl,
    cfg.requireDistributedRateLimit
  );

  if (cfg.environment !== 'production' && cfg.environment !== 'staging') {
    return;
  }

  validateDatabaseUrlConfig(cfg.environment, cfg.databaseUrl);

  if (!cfg.s3AccessKeyId || !cfg.s3SecretAccessKey || !cfg.s3Bucket) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `Object storage credentials and bucket must be configured in '${cfg.environment}' environment`,
      500
    );
  }

  if (cfg.auth.standaloneAuthEnabled && cfg.auth.email.provider === 'mock') {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `EMAIL_PROVIDER=mock is forbidden when standalone auth is enabled in '${cfg.environment}' environment`,
      500
    );
  }

  if (cfg.auth.argon2.memoryCostKiB < 19456) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `AUTH_ARGON2_MEMORY_KIB must be at least 19456 KiB (OWASP baseline) in '${cfg.environment}' environment`,
      500
    );
  }
}

const resolvedRegion = process.env.S3_REGION || process.env.AWS_REGION || 'auto';
const resolvedBucket = process.env.S3_BUCKET || process.env.S3_WORM_BUCKET || 'audittrail-evidence';
const resolvedAccessKeyId = process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
const resolvedSecretAccessKey = process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY;

export const config: AppConfig = {
  port: parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '0.0.0.0',
  trustProxy: process.env.TRUST_PROXY === 'true',
  databaseUrl: process.env.DATABASE_URL || '',
  forgeAppId: process.env.FORGE_APP_ID || 'c8b9d31e-4512-4cf0-8ef5-9a842f1b0a11',
  forgeAppAri: process.env.FORGE_APP_ARI || 'ari:cloud:ecosystem::app/c8b9d31e-4512-4cf0-8ef5-9a842f1b0a11',
  // Official Atlassian Forge Invocation Token (FIT) JWKS endpoint
  forgeJwksUrl: process.env.FORGE_JWKS_URL || 'https://forge.cdn.prod.atlassian-dev.net/.well-known/jwks.json',
  vertexAiProjectId: process.env.VERTEX_AI_PROJECT_ID,
  vertexAiLocation: process.env.VERTEX_AI_LOCATION || 'us-central1',
  s3Endpoint: process.env.S3_ENDPOINT,
  s3Region: resolvedRegion,
  s3Bucket: resolvedBucket,
  s3AccessKeyId: resolvedAccessKeyId,
  s3SecretAccessKey: resolvedSecretAccessKey,
  s3WormBucket: resolvedBucket,
  awsRegion: resolvedRegion,
  awsAccessKeyId: resolvedAccessKeyId,
  awsSecretAccessKey: resolvedSecretAccessKey,
  s3ObjectLockEnabled: process.env.S3_OBJECT_LOCK_ENABLED === 'true',
  s3ObjectLockMode: (process.env.S3_OBJECT_LOCK_MODE || 'GOVERNANCE') as 'GOVERNANCE' | 'COMPLIANCE',
  s3RetentionYears: parseInt(process.env.S3_RETENTION_YEARS || '10', 10),
  maxEvidenceFileSizeBytes: parseInt(process.env.MAX_EVIDENCE_FILE_SIZE_BYTES || String(50 * 1024 * 1024), 10),
  presignedUploadExpirySeconds: parseInt(process.env.PRESIGNED_UPLOAD_EXPIRY_SECONDS || '900', 10),
  presignedDownloadExpirySeconds: parseInt(process.env.PRESIGNED_DOWNLOAD_EXPIRY_SECONDS || '300', 10),
  environment: resolveEnvironment(process.env.NODE_ENV),
  allowInsecureDevHeaderBypass: process.env.ALLOW_INSECURE_DEV_HEADER_BYPASS === 'true',
  rateLimitRedisUrl: process.env.RATE_LIMIT_REDIS_URL,
  requireDistributedRateLimit: process.env.REQUIRE_DISTRIBUTED_RATE_LIMIT === 'true',
  auth: buildAuthConfigFromEnv(),
};

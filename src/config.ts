import dotenv from 'dotenv';
import { AuthConfig, buildAuthConfigFromEnv } from './auth/auth-config';

dotenv.config();

export interface AppConfig {
  port: number;
  host: string;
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
  environment: 'development' | 'staging' | 'production' | 'test';
  auth: AuthConfig;
}

const resolvedRegion = process.env.S3_REGION || process.env.AWS_REGION || 'us-east-005';
const resolvedBucket = process.env.S3_BUCKET || process.env.S3_WORM_BUCKET || 'audittrail-evidence';
const resolvedAccessKeyId = process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
const resolvedSecretAccessKey = process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY;

export const config: AppConfig = {
  port: parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '0.0.0.0',
  databaseUrl: process.env.DATABASE_URL || 'postgres://audittrail_app:secret@localhost:5432/audittrail_db',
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
  environment: (process.env.NODE_ENV as AppConfig['environment']) || 'development',
  auth: buildAuthConfigFromEnv(),
};

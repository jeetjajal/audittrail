import {
  S3Client,
  S3ClientConfig,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import crypto from 'crypto';
import path from 'path';
import { config } from '../config';

export const ALLOWED_EVIDENCE_MIME_TYPES: Record<string, string[]> = {
  'application/pdf': ['.pdf'],
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/tiff': ['.tif', '.tiff'],
  'text/plain': ['.txt', '.log'],
  'text/csv': ['.csv'],
  'application/json': ['.json'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
  'application/zip': ['.zip'],
};

const PLACEHOLDER_VALUES = new Set([
  '',
  'your-b2-key-id',
  'your-b2-application-key',
  'your-aws-access-key-id',
  'your-aws-secret-access-key',
  'your-compliance-worm-bucket',
]);

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;
const UUID_SEGMENT_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class StorageServiceError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(code: string, message: string, statusCode: number = 400) {
    super(message);
    this.name = 'StorageServiceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface PresignedUploadResult {
  uploadUrl: string;
  s3Uri: string;
  s3Key: string;
  bucket: string;
  expiresInSeconds: number;
  objectLockEnabled: boolean;
  objectLockMode?: 'GOVERNANCE' | 'COMPLIANCE';
  retentionUntilDate?: string;
  maxFileSizeBytes: number;
  isMock: boolean;
}

export interface PresignedDownloadResult {
  downloadUrl: string;
  s3Key: string;
  expiresInSeconds: number;
  isMock: boolean;
}

export interface VerifiedObjectResult {
  s3Key: string;
  s3Uri: string;
  sha256Checksum: string;
  fileSizeBytes: number;
  versionId?: string;
  verifiedAt: string;
  isMock: boolean;
}

interface MockStoredObject {
  buffer: Buffer;
  contentType: string;
  versionId: string;
  uploadedAt: string;
}

export class S3Service {
  private static s3ClientInstance: S3Client | null = null;
  private static cachedClientSignature: string | null = null;
  private static testingClientOverride: S3Client | null = null;
  private static readonly MAX_MOCK_STORE_ENTRIES = 200;
  private static readonly MAX_MOCK_STORE_TOTAL_BYTES = 100 * 1024 * 1024;
  // Bounded local dev/test store when live B2/S3 credentials are inactive
  private static mockObjectStore: Map<string, MockStoredObject> = new Map();

  private static assertStorageConfiguredIfProduction(): void {
    const env = (process.env.NODE_ENV || config.environment || 'development').toLowerCase();
    if ((env === 'production' || env === 'staging') && !this.isConfigured()) {
      throw new StorageServiceError(
        'STORAGE_NOT_CONFIGURED',
        `Object storage (Cloudflare R2 / S3) must be configured in '${env}' environment`,
        503
      );
    }
  }

  public static verifyMagicBytes(buffer: Buffer, mimeType: string): void {
    if (!buffer || buffer.length === 0) {
      throw new StorageServiceError('EMPTY_FILE_NOT_ALLOWED', 'Evidence file cannot be empty', 400);
    }

    if (mimeType === 'application/pdf') {
      if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
        throw new StorageServiceError(
          'INVALID_FILE_CONTENT',
          'File content does not match declared application/pdf signature',
          400
        );
      }
    } else if (mimeType === 'image/png') {
      const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      if (buffer.length < 8 || !buffer.subarray(0, 8).equals(pngSig)) {
        throw new StorageServiceError(
          'INVALID_FILE_CONTENT',
          'File content does not match declared image/png signature',
          400
        );
      }
    } else if (mimeType === 'image/jpeg') {
      if (buffer.length < 3 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer[2] !== 0xff) {
        throw new StorageServiceError(
          'INVALID_FILE_CONTENT',
          'File content does not match declared image/jpeg signature',
          400
        );
      }
    } else if (mimeType === 'image/tiff') {
      const le = buffer.length >= 4 && buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00;
      const be = buffer.length >= 4 && buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a;
      if (!le && !be) {
        throw new StorageServiceError(
          'INVALID_FILE_CONTENT',
          'File content does not match declared image/tiff signature',
          400
        );
      }
    } else if (
      mimeType === 'application/zip' ||
      mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      if (buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
        throw new StorageServiceError(
          'INVALID_FILE_CONTENT',
          `File content does not match declared ${mimeType} archive signature`,
          400
        );
      }
    }
  }

  private static putBoundedMockObject(key: string, entry: MockStoredObject): void {
    let totalBytes = entry.buffer.length;
    for (const [k, existing] of this.mockObjectStore.entries()) {
      if (k !== key) {
        totalBytes += existing.buffer.length;
      }
    }

    while (
      this.mockObjectStore.size >= this.MAX_MOCK_STORE_ENTRIES ||
      totalBytes > this.MAX_MOCK_STORE_TOTAL_BYTES
    ) {
      const oldestKey = this.mockObjectStore.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const evicted = this.mockObjectStore.get(oldestKey);
      this.mockObjectStore.delete(oldestKey);
      if (evicted) {
        totalBytes -= evicted.buffer.length;
      }
    }

    this.mockObjectStore.set(key, entry);
  }

  public static getStorageSettings() {
    const endpoint = process.env.S3_ENDPOINT || config.s3Endpoint;
    const region = process.env.S3_REGION || process.env.AWS_REGION || config.s3Region;
    const bucket = process.env.S3_BUCKET || process.env.S3_WORM_BUCKET || config.s3Bucket;
    const accessKeyId = process.env.S3_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID || config.s3AccessKeyId;
    const secretAccessKey =
      process.env.S3_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY || config.s3SecretAccessKey;

    return {
      endpoint,
      region,
      bucket,
      accessKeyId,
      secretAccessKey,
      objectLockEnabled: config.s3ObjectLockEnabled,
      objectLockMode: config.s3ObjectLockMode,
      retentionYears: config.s3RetentionYears,
      maxFileSizeBytes: config.maxEvidenceFileSizeBytes,
      uploadExpirySeconds: config.presignedUploadExpirySeconds,
      downloadExpirySeconds: config.presignedDownloadExpirySeconds,
    };
  }

  public static isConfigured(): boolean {
    if (this.testingClientOverride) {
      return true;
    }

    // Prevent automated test suites from making unintended live network calls using local .env
    const isTestRuntime =
      process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined;
    if (isTestRuntime && process.env.ALLOW_LIVE_S3_IN_TESTS !== 'true') {
      return false;
    }

    const settings = this.getStorageSettings();
    return Boolean(
      settings.accessKeyId &&
        settings.secretAccessKey &&
        settings.bucket &&
        !PLACEHOLDER_VALUES.has(settings.accessKeyId) &&
        !PLACEHOLDER_VALUES.has(settings.secretAccessKey) &&
        !PLACEHOLDER_VALUES.has(settings.bucket)
    );
  }

  public static buildClientConfig(): S3ClientConfig {
    const settings = this.getStorageSettings();
    const clientConfig: S3ClientConfig = {
      region: settings.region,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    };

    if (settings.accessKeyId && settings.secretAccessKey) {
      clientConfig.credentials = {
        accessKeyId: settings.accessKeyId,
        secretAccessKey: settings.secretAccessKey,
      };
    }

    if (settings.endpoint) {
      clientConfig.endpoint = settings.endpoint;
      clientConfig.forcePathStyle = true; // Required for Backblaze B2, MinIO, and custom S3 endpoints
    }

    return clientConfig;
  }

  private static getClient(): S3Client {
    if (this.testingClientOverride) {
      return this.testingClientOverride;
    }

    const settings = this.getStorageSettings();
    const signature = `${settings.endpoint || ''}|${settings.region}|${settings.bucket}|${Boolean(settings.accessKeyId)}`;

    if (!this.s3ClientInstance || this.cachedClientSignature !== signature) {
      this.s3ClientInstance = new S3Client(this.buildClientConfig());
      this.cachedClientSignature = signature;
    }

    return this.s3ClientInstance;
  }

  public static setClientForTesting(client: S3Client | null): void {
    this.testingClientOverride = client;
  }

  public static clearMockStore(): void {
    this.mockObjectStore.clear();
  }

  /**
   * Validates and sanitizes an evidence filename, rejecting traversal sequences and invalid extensions.
   */
  public static validateFileMetadata(options: {
    fileName: string;
    mimeType: string;
    fileSizeBytes?: number;
    sha256Checksum?: string;
  }): { sanitizedFileName: string } {
    const { fileName, mimeType, fileSizeBytes, sha256Checksum } = options;

    if (!fileName || typeof fileName !== 'string') {
      throw new StorageServiceError('INVALID_FILENAME', 'fileName is required', 400);
    }

    // Explicitly block path traversal, directory separators, null bytes, and control chars
    if (
      fileName.includes('..') ||
      fileName.includes('/') ||
      fileName.includes('\\') ||
      /[\x00-\x1f\x7f]/.test(fileName)
    ) {
      throw new StorageServiceError(
        'INVALID_FILENAME',
        'Invalid fileName: directory separators and path traversal sequences are prohibited',
        400
      );
    }

    const trimmed = fileName.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..') {
      throw new StorageServiceError('INVALID_FILENAME', 'Invalid fileName', 400);
    }

    if (!mimeType || !ALLOWED_EVIDENCE_MIME_TYPES[mimeType]) {
      throw new StorageServiceError(
        'INVALID_FILE_TYPE',
        `Unsupported MIME type: ${mimeType || 'empty'}`,
        400
      );
    }

    const sanitizedFileName = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_');
    const ext = path.extname(sanitizedFileName).toLowerCase();
    const allowedExts = ALLOWED_EVIDENCE_MIME_TYPES[mimeType];
    if (!ext || !allowedExts.includes(ext)) {
      throw new StorageServiceError(
        'INVALID_FILE_TYPE',
        `File extension '${ext || 'none'}' does not match declared MIME type '${mimeType}'`,
        400
      );
    }

    if (sha256Checksum !== undefined && !SHA256_HEX_REGEX.test(sha256Checksum)) {
      throw new StorageServiceError(
        'INVALID_CHECKSUM',
        'sha256Checksum must be a valid 64-character hexadecimal SHA-256 string',
        400
      );
    }

    const { maxFileSizeBytes } = this.getStorageSettings();
    if (fileSizeBytes !== undefined) {
      if (typeof fileSizeBytes !== 'number' || Number.isNaN(fileSizeBytes) || fileSizeBytes <= 0) {
        throw new StorageServiceError(
          'EMPTY_FILE_NOT_ALLOWED',
          'Evidence files must be non-empty (> 0 bytes)',
          400
        );
      }
      if (fileSizeBytes > maxFileSizeBytes) {
        throw new StorageServiceError(
          'FILE_TOO_LARGE',
          `File size (${fileSizeBytes} bytes) exceeds the ${Math.round(maxFileSizeBytes / (1024 * 1024))} MB limit`,
          413
        );
      }
    }

    return { sanitizedFileName };
  }

  /**
   * Builds canonical object key: evidence/{tenantId}/{uuid}/{filename}
   */
  public static buildTenantObjectKey(
    authenticatedOrgId: string,
    fileName: string,
    uuid: string = crypto.randomUUID()
  ): string {
    if (!UUID_SEGMENT_REGEX.test(authenticatedOrgId)) {
      throw new StorageServiceError('INVALID_TENANT', 'Authenticated organization ID is invalid', 403);
    }
    if (!UUID_SEGMENT_REGEX.test(uuid)) {
      throw new StorageServiceError('INVALID_OBJECT_KEY', 'Object UUID segment is invalid', 400);
    }
    const cleanName = path.basename(fileName).replace(/[^a-zA-Z0-9._-]/g, '_');
    return `evidence/${authenticatedOrgId}/${uuid}/${cleanName}`;
  }

  /**
   * Strictly enforces tenant object-key isolation against server-authenticated organizationId.
   * Never accepts client-supplied organizationId values for prefix authorization.
   */
  public static parseAndAuthorizeTenantKey(
    authenticatedOrgId: string,
    s3UriOrKey: string,
    options: { requireActiveBucket?: boolean } = {}
  ): { bucket: string; s3Key: string } {
    if (!authenticatedOrgId || !UUID_SEGMENT_REGEX.test(authenticatedOrgId)) {
      throw new StorageServiceError('UNAUTHORIZED', 'Missing valid authenticated tenant context', 403);
    }

    if (!s3UriOrKey || typeof s3UriOrKey !== 'string') {
      throw new StorageServiceError('INVALID_OBJECT_KEY', 'Storage URI or key is required', 400);
    }

    const settings = this.getStorageSettings();
    let bucket = settings.bucket;
    let rawKey = s3UriOrKey.trim();

    if (rawKey.startsWith('s3://')) {
      const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(rawKey);
      if (!match) {
        throw new StorageServiceError('INVALID_OBJECT_KEY', 'Malformed s3:// storage URI', 400);
      }
      bucket = match[1];
      rawKey = match[2];

      if (options.requireActiveBucket && bucket !== settings.bucket) {
        throw new StorageServiceError(
          'INVALID_BUCKET',
          'Storage URI references an unauthorized or unconfigured bucket',
          403
        );
      }
    }

    // Block traversal, null bytes, backslashes, or double slashes
    if (
      rawKey.startsWith('/') ||
      rawKey.includes('..') ||
      rawKey.includes('\\') ||
      rawKey.includes('//') ||
      /[\x00-\x1f\x7f]/.test(rawKey)
    ) {
      throw new StorageServiceError(
        'INVALID_OBJECT_KEY',
        'Object key contains forbidden path characters',
        400
      );
    }

    const expectedPrefix = `evidence/${authenticatedOrgId}/`;
    if (!rawKey.startsWith(expectedPrefix)) {
      throw new StorageServiceError(
        'CROSS_TENANT_KEY_FORBIDDEN',
        'Access denied: object key does not belong to the authenticated organization prefix',
        403
      );
    }

    // Strict canonical match: evidence/{tenantId}/{uuid}/{filename}
    const remainder = rawKey.slice(expectedPrefix.length);
    const segments = remainder.split('/');
    if (
      segments.length !== 2 ||
      !UUID_SEGMENT_REGEX.test(segments[0]) ||
      !segments[1] ||
      segments[1] === '.'
    ) {
      throw new StorageServiceError(
        'INVALID_OBJECT_KEY',
        'Object key must conform to evidence/{tenantId}/{uuid}/{filename}',
        400
      );
    }

    return { bucket, s3Key: rawKey };
  }

  /**
   * Computes lowercase SHA-256 hex digest and byte length directly from an in-memory Buffer.
   */
  public static computeSha256(buffer: Buffer): { sha256Checksum: string; fileSizeBytes: number } {
    const sha256Checksum = crypto.createHash('sha256').update(buffer).digest('hex');
    return { sha256Checksum, fileSizeBytes: buffer.length };
  }

  /**
   * Generates a short-lived Presigned Upload URL scoped strictly to evidence/{tenantId}/{uuid}/{filename}.
   */
  public static async generatePresignedUploadUrl(options: {
    organizationId: string;
    fileName: string;
    mimeType: string;
    sha256Checksum?: string;
    fileSizeBytes?: number;
    retentionYears?: number;
  }): Promise<PresignedUploadResult> {
    const { organizationId, fileName, mimeType, sha256Checksum, fileSizeBytes } = options;
    const { sanitizedFileName } = this.validateFileMetadata({
      fileName,
      mimeType,
      fileSizeBytes,
      sha256Checksum,
    });

    const settings = this.getStorageSettings();
    const s3Key = this.buildTenantObjectKey(organizationId, sanitizedFileName);
    const s3Uri = `s3://${settings.bucket}/${s3Key}`;
    const expiresInSeconds = settings.uploadExpirySeconds;

    const retentionYears = options.retentionYears || settings.retentionYears || 10;
    const retainUntil = new Date();
    retainUntil.setFullYear(retainUntil.getFullYear() + retentionYears);
    const retentionUntilDateStr = retainUntil.toISOString();

    this.assertStorageConfiguredIfProduction();

    if (this.isConfigured()) {
      try {
        const client = this.getClient();
        const commandInput: Record<string, unknown> = {
          Bucket: settings.bucket,
          Key: s3Key,
          ContentType: mimeType,
        };
        if (fileSizeBytes !== undefined) {
          commandInput.ContentLength = fileSizeBytes;
        }

        // Keep Object Lock opt-in only
        if (settings.objectLockEnabled) {
          commandInput.ObjectLockMode = settings.objectLockMode;
          commandInput.ObjectLockRetainUntilDate = retainUntil;
        }

        const command = new PutObjectCommand(commandInput as any);
        const uploadUrl = await getSignedUrl(client, command, { expiresIn: expiresInSeconds });

        return {
          uploadUrl,
          s3Uri,
          s3Key,
          bucket: settings.bucket,
          expiresInSeconds,
          objectLockEnabled: settings.objectLockEnabled,
          objectLockMode: settings.objectLockEnabled ? settings.objectLockMode : undefined,
          retentionUntilDate: settings.objectLockEnabled ? retentionUntilDateStr : undefined,
          maxFileSizeBytes: settings.maxFileSizeBytes,
          isMock: false,
        };
      } catch (err) {
        throw this.sanitizeStorageError(err, 'Failed to generate presigned upload URL');
      }
    }

    const mockHost = `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
    return {
      uploadUrl: `${mockHost}/api/v1/documents/mock-upload/${s3Key}`,
      s3Uri,
      s3Key,
      bucket: settings.bucket,
      expiresInSeconds,
      objectLockEnabled: false,
      retentionUntilDate: retentionUntilDateStr,
      maxFileSizeBytes: settings.maxFileSizeBytes,
      isMock: true,
    };
  }

  /**
   * Generates a short-lived Presigned Download URL after verifying tenant object-key ownership.
   */
  public static async generatePresignedDownloadUrl(options: {
    organizationId: string;
    s3UriOrKey: string;
    fileName?: string;
  }): Promise<PresignedDownloadResult> {
    const { organizationId, s3UriOrKey, fileName } = options;
    const { bucket, s3Key } = this.parseAndAuthorizeTenantKey(organizationId, s3UriOrKey);
    const settings = this.getStorageSettings();
    const expiresInSeconds = settings.downloadExpirySeconds;

    const safeDispositionName = fileName
      ? path.basename(fileName).replace(/["\\\r\n]/g, '_')
      : undefined;

    this.assertStorageConfiguredIfProduction();

    if (this.isConfigured()) {
      try {
        const client = this.getClient();
        const command = new GetObjectCommand({
          Bucket: bucket,
          Key: s3Key,
          ResponseContentDisposition: safeDispositionName
            ? `attachment; filename="${safeDispositionName}"`
            : undefined,
        });

        const downloadUrl = await getSignedUrl(client, command, { expiresIn: expiresInSeconds });
        return {
          downloadUrl,
          s3Key,
          expiresInSeconds,
          isMock: false,
        };
      } catch (err) {
        throw this.sanitizeStorageError(err, 'Failed to generate presigned download URL');
      }
    }

    const mockHost = `http://${config.host === '0.0.0.0' ? '127.0.0.1' : config.host}:${config.port}`;
    return {
      downloadUrl: `${mockHost}/api/v1/documents/mock-download/${s3Key}`,
      s3Key,
      expiresInSeconds,
      isMock: true,
    };
  }

  /**
   * Uploads verified bytes directly via S3 client (or mock store when unconfigured) for server-side uploads/tests.
   */
  public static async uploadObjectBuffer(options: {
    organizationId: string;
    s3Key: string;
    buffer: Buffer;
    mimeType: string;
  }): Promise<VerifiedObjectResult> {
    const { organizationId, s3Key, buffer, mimeType } = options;
    const { bucket, s3Key: authorizedKey } = this.parseAndAuthorizeTenantKey(organizationId, s3Key, {
      requireActiveBucket: true,
    });

    if (!buffer || buffer.length === 0) {
      throw new StorageServiceError(
        'EMPTY_FILE_NOT_ALLOWED',
        'Cannot upload an empty (0-byte) evidence file',
        400
      );
    }

    const settings = this.getStorageSettings();
    if (buffer.length > settings.maxFileSizeBytes) {
      throw new StorageServiceError(
        'FILE_TOO_LARGE',
        `File size (${buffer.length} bytes) exceeds maximum allowed ${settings.maxFileSizeBytes} bytes`,
        413
      );
    }

    const { sha256Checksum, fileSizeBytes } = this.computeSha256(buffer);
    const s3Uri = `s3://${bucket}/${authorizedKey}`;

    this.assertStorageConfiguredIfProduction();

    if (this.isConfigured()) {
      try {
        const client = this.getClient();
        const putRes = await client.send(
          new PutObjectCommand({
            Bucket: bucket,
            Key: authorizedKey,
            Body: buffer,
            ContentType: mimeType,
            ContentLength: fileSizeBytes,
          })
        );
        return {
          s3Key: authorizedKey,
          s3Uri,
          sha256Checksum,
          fileSizeBytes,
          versionId: putRes.VersionId,
          verifiedAt: new Date().toISOString(),
          isMock: false,
        };
      } catch (err) {
        throw this.sanitizeStorageError(err, 'Failed to upload evidence object');
      }
    }

    const versionId = crypto.randomUUID();
    this.putBoundedMockObject(authorizedKey, {
      buffer: Buffer.from(buffer),
      contentType: mimeType,
      versionId,
      uploadedAt: new Date().toISOString(),
    });

    return {
      s3Key: authorizedKey,
      s3Uri,
      sha256Checksum,
      fileSizeBytes,
      versionId,
      verifiedAt: new Date().toISOString(),
      isMock: true,
    };
  }

  /**
   * Stores uploaded bytes in local mock storage during local dev/testing (mock-upload endpoint).
   */
  public static storeMockUploadedBytes(
    organizationId: string,
    s3Key: string,
    buffer: Buffer,
    mimeType: string
  ): VerifiedObjectResult {
    const { bucket, s3Key: authorizedKey } = this.parseAndAuthorizeTenantKey(organizationId, s3Key);

    if (!buffer || buffer.length === 0) {
      throw new StorageServiceError(
        'EMPTY_FILE_NOT_ALLOWED',
        'Uploaded evidence file cannot be empty (0 bytes)',
        400
      );
    }

    const { maxFileSizeBytes } = this.getStorageSettings();
    if (buffer.length > maxFileSizeBytes) {
      throw new StorageServiceError(
        'FILE_TOO_LARGE',
        `Uploaded payload (${buffer.length} bytes) exceeds 50 MB limit`,
        413
      );
    }

    if (!ALLOWED_EVIDENCE_MIME_TYPES[mimeType]) {
      throw new StorageServiceError(
        'INVALID_FILE_TYPE',
        `Unsupported MIME type: ${mimeType || 'empty'}`,
        400
      );
    }

    this.verifyMagicBytes(buffer, mimeType);

    const { sha256Checksum, fileSizeBytes } = this.computeSha256(buffer);
    const versionId = crypto.randomUUID();
    this.putBoundedMockObject(authorizedKey, {
      buffer: Buffer.from(buffer),
      contentType: mimeType,
      versionId,
      uploadedAt: new Date().toISOString(),
    });

    return {
      s3Key: authorizedKey,
      s3Uri: `s3://${bucket}/${authorizedKey}`,
      sha256Checksum,
      fileSizeBytes,
      versionId,
      verifiedAt: new Date().toISOString(),
      isMock: true,
    };
  }

  /**
   * Fetches actual object bytes from B2/S3 (or mock store), computes real SHA-256 and size,
   * enforces max 50 MB size and non-empty check, and rejects any mismatch.
   */
  public static async verifyAndMeasureObject(options: {
    organizationId: string;
    s3UriOrKey: string;
    expectedSha256?: string;
    expectedSizeBytes?: number;
    expectedMimeType?: string;
    requireActiveBucket?: boolean;
  }): Promise<VerifiedObjectResult> {
    const {
      organizationId,
      s3UriOrKey,
      expectedSha256,
      expectedSizeBytes,
      expectedMimeType,
      requireActiveBucket = false,
    } = options;

    this.assertStorageConfiguredIfProduction();

    if (expectedSha256 !== undefined && !SHA256_HEX_REGEX.test(expectedSha256)) {
      throw new StorageServiceError(
        'INVALID_CHECKSUM',
        'sha256Checksum must be a valid 64-character hexadecimal SHA-256 string',
        400
      );
    }

    const { bucket, s3Key } = this.parseAndAuthorizeTenantKey(organizationId, s3UriOrKey, {
      requireActiveBucket,
    });
    const { maxFileSizeBytes } = this.getStorageSettings();

    let computedSha256: string;
    let actualByteLength = 0;
    let versionId: string | undefined;
    let isMock = false;

    if (this.isConfigured()) {
      const client = this.getClient();
      try {
        // 1. Pre-flight HeadObject to reject missing, empty, or oversized objects before streaming
        const headRes = await client.send(
          new HeadObjectCommand({ Bucket: bucket, Key: s3Key })
        );
        if (headRes.ContentLength !== undefined) {
          if (headRes.ContentLength <= 0) {
            throw new StorageServiceError(
              'EMPTY_FILE_NOT_ALLOWED',
              'Uploaded object is empty (0 bytes)',
              400
            );
          }
          if (headRes.ContentLength > maxFileSizeBytes) {
            throw new StorageServiceError(
              'FILE_TOO_LARGE',
              `Uploaded object (${headRes.ContentLength} bytes) exceeds 50 MB limit`,
              413
            );
          }
        }

        // 2. Stream actual bytes and compute SHA-256 incrementally
        const getRes = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: s3Key })
        );
        versionId = getRes.VersionId || headRes.VersionId;

        const streamResult = await this.hashBodyStream(getRes.Body, maxFileSizeBytes);
        computedSha256 = streamResult.sha256Checksum;
        actualByteLength = streamResult.fileSizeBytes;
      } catch (err) {
        if (err instanceof StorageServiceError) {
          throw err;
        }
        throw this.sanitizeStorageError(err, 'Unable to read or verify stored evidence object');
      }
    } else {
      isMock = true;
      const mockObj = this.mockObjectStore.get(s3Key);
      if (!mockObj) {
        throw new StorageServiceError(
          'OBJECT_NOT_UPLOADED',
          'Object bytes were not uploaded to storage before registration (metadata-only validation rejected)',
          400
        );
      }
      const hashed = this.computeSha256(mockObj.buffer);
      if (expectedMimeType) {
        this.verifyMagicBytes(mockObj.buffer, expectedMimeType);
      }
      computedSha256 = hashed.sha256Checksum;
      actualByteLength = hashed.fileSizeBytes;
      versionId = mockObj.versionId;
    }

    if (actualByteLength <= 0) {
      throw new StorageServiceError(
        'EMPTY_FILE_NOT_ALLOWED',
        'Evidence object contains 0 bytes and cannot be registered',
        400
      );
    }

    if (actualByteLength > maxFileSizeBytes) {
      throw new StorageServiceError(
        'FILE_TOO_LARGE',
        `Verified file size (${actualByteLength} bytes) exceeds 50 MB limit`,
        413
      );
    }

    if (expectedSha256 && computedSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new StorageServiceError(
        'CHECKSUM_MISMATCH',
        'Integrity violation: uploaded object bytes do not match expected SHA-256 checksum',
        409
      );
    }

    if (expectedSizeBytes !== undefined && actualByteLength !== expectedSizeBytes) {
      throw new StorageServiceError(
        'FILE_SIZE_MISMATCH',
        `Integrity violation: uploaded object size (${actualByteLength} bytes) does not match reported size (${expectedSizeBytes} bytes)`,
        400
      );
    }

    return {
      s3Key,
      s3Uri: `s3://${bucket}/${s3Key}`,
      sha256Checksum: computedSha256,
      fileSizeBytes: actualByteLength,
      versionId,
      verifiedAt: new Date().toISOString(),
      isMock,
    };
  }

  /**
   * Downloads object bytes from B2/S3 (or mock store) and verifies against expected SHA-256 checksum.
   */
  public static async downloadAndVerifyObject(options: {
    organizationId: string;
    s3UriOrKey: string;
    expectedSha256: string;
  }): Promise<{ buffer: Buffer; sha256Checksum: string; fileSizeBytes: number; contentType?: string }> {
    const { organizationId, s3UriOrKey, expectedSha256 } = options;
    this.assertStorageConfiguredIfProduction();
    const { bucket, s3Key } = this.parseAndAuthorizeTenantKey(organizationId, s3UriOrKey);
    const { maxFileSizeBytes } = this.getStorageSettings();

    let buffer: Buffer;
    let contentType: string | undefined;

    if (this.isConfigured()) {
      const client = this.getClient();
      try {
        const getRes = await client.send(
          new GetObjectCommand({ Bucket: bucket, Key: s3Key })
        );
        contentType = getRes.ContentType;
        buffer = await this.readBodyToBuffer(getRes.Body, maxFileSizeBytes);
      } catch (err) {
        if (err instanceof StorageServiceError) {
          throw err;
        }
        throw this.sanitizeStorageError(err, 'Failed to download evidence object');
      }
    } else {
      const mockObj = this.mockObjectStore.get(s3Key);
      if (!mockObj) {
        throw new StorageServiceError('OBJECT_NOT_FOUND', 'Evidence object not found in storage', 404);
      }
      buffer = Buffer.from(mockObj.buffer);
      contentType = mockObj.contentType;
    }

    const { sha256Checksum, fileSizeBytes } = this.computeSha256(buffer);
    if (sha256Checksum.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new StorageServiceError(
        'CHECKSUM_MISMATCH',
        'Downloaded evidence bytes failed SHA-256 integrity verification',
        409
      );
    }

    return { buffer, sha256Checksum, fileSizeBytes, contentType };
  }

  public static getMockObject(organizationId: string, s3Key: string): MockStoredObject | null {
    const { s3Key: authorizedKey } = this.parseAndAuthorizeTenantKey(organizationId, s3Key);
    return this.mockObjectStore.get(authorizedKey) || null;
  }

  public static async deleteRejectedObject(options: {
    organizationId: string;
    s3UriOrKey: string;
  }): Promise<void> {
    const { bucket, s3Key } = this.parseAndAuthorizeTenantKey(options.organizationId, options.s3UriOrKey);
    if (this.isConfigured()) {
      try {
        const client = this.getClient();
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: s3Key }));
      } catch {
        // Best-effort orphan cleanup
      }
      return;
    }
    this.mockObjectStore.delete(s3Key);
  }

  /**
   * Cryptographically validates byte-level SHA-256 checksum of an in-memory Buffer.
   */
  public static verifyChecksum(buffer: Buffer, expectedSha256: string): boolean {
    if (!SHA256_HEX_REGEX.test(expectedSha256)) {
      return false;
    }
    const actualHash = crypto.createHash('sha256').update(buffer).digest('hex');
    return actualHash.toLowerCase() === expectedSha256.toLowerCase();
  }

  private static async hashBodyStream(
    body: unknown,
    maxBytes: number
  ): Promise<{ sha256Checksum: string; fileSizeBytes: number }> {
    if (!body) {
      return { sha256Checksum: this.computeSha256(Buffer.alloc(0)).sha256Checksum, fileSizeBytes: 0 };
    }

    if (Buffer.isBuffer(body)) {
      if (body.length > maxBytes) {
        throw new StorageServiceError('FILE_TOO_LARGE', 'Uploaded object exceeds maximum allowed size', 413);
      }
      return this.computeSha256(body);
    }

    if (body instanceof Uint8Array) {
      const buf = Buffer.from(body);
      if (buf.length > maxBytes) {
        throw new StorageServiceError('FILE_TOO_LARGE', 'Uploaded object exceeds maximum allowed size', 413);
      }
      return this.computeSha256(buf);
    }

    const hash = crypto.createHash('sha256');
    let totalBytes = 0;

    if (typeof (body as any).transformToByteArray === 'function' && !(body as any)[Symbol.asyncIterator]) {
      const bytes: Uint8Array = await (body as any).transformToByteArray();
      if (bytes.length > maxBytes) {
        throw new StorageServiceError('FILE_TOO_LARGE', 'Uploaded object exceeds maximum allowed size', 413);
      }
      hash.update(bytes);
      return { sha256Checksum: hash.digest('hex'), fileSizeBytes: bytes.length };
    }

    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        throw new StorageServiceError('FILE_TOO_LARGE', 'Uploaded object exceeds maximum allowed size', 413);
      }
      hash.update(buf);
    }

    return { sha256Checksum: hash.digest('hex'), fileSizeBytes: totalBytes };
  }

  private static async readBodyToBuffer(body: unknown, maxBytes: number): Promise<Buffer> {
    if (!body) {
      return Buffer.alloc(0);
    }
    if (Buffer.isBuffer(body)) {
      if (body.length > maxBytes) {
        throw new StorageServiceError('FILE_TOO_LARGE', 'Object exceeds maximum allowed size', 413);
      }
      return body;
    }
    if (body instanceof Uint8Array) {
      const buf = Buffer.from(body);
      if (buf.length > maxBytes) {
        throw new StorageServiceError('FILE_TOO_LARGE', 'Object exceeds maximum allowed size', 413);
      }
      return buf;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of body as AsyncIterable<Uint8Array | string>) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        throw new StorageServiceError('FILE_TOO_LARGE', 'Object exceeds maximum allowed size', 413);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  /**
   * Maps SDK exceptions to safe error codes without leaking credentials, signed URLs, or headers.
   */
  public static sanitizeStorageError(err: unknown, fallbackMessage: string): StorageServiceError {
    const anyErr = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
    const awsCode = anyErr?.Code || anyErr?.name || '';
    const httpStatus = anyErr?.$metadata?.httpStatusCode;

    if (awsCode === 'NoSuchKey' || awsCode === 'NotFound' || httpStatus === 404) {
      return new StorageServiceError('OBJECT_NOT_UPLOADED', 'Requested evidence object was not found in storage', 404);
    }

    if (
      awsCode === 'InvalidAccessKeyId' ||
      awsCode === 'SignatureDoesNotMatch' ||
      awsCode === 'AccessDenied' ||
      httpStatus === 401 ||
      httpStatus === 403
    ) {
      return new StorageServiceError(
        'STORAGE_AUTH_ERROR',
        'Object storage authentication or bucket authorization failed',
        502
      );
    }

    return new StorageServiceError('STORAGE_ACCESS_ERROR', fallbackMessage, 502);
  }
}

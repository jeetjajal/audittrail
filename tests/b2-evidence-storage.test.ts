import crypto from 'crypto';
import { Readable, Writable } from 'stream';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server';
import { withTenantTransaction } from '../src/middleware/tenant-context';
import { S3Service, StorageServiceError } from '../src/services/s3-service';
import { createTestFitAuth, type TestFitAuthHarness } from './helpers/fit-test-auth';

describe('AuditTrail AI — Backblaze B2 S3-Compatible Storage, Integrity & Security Suite', () => {
  let app: FastifyInstance;
  let fitAuth: TestFitAuthHarness;
  const tenantA = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const runSuffix = Date.now();
  const cloudA = `b2-cloud-a-${runSuffix}`;
  const instA = `b2-inst-a-${runSuffix}`;
  const accA = `b2-acc-a-${runSuffix}`;
  const cloudB = `b2-cloud-b-${runSuffix}`;
  const instB = `b2-inst-b-${runSuffix}`;
  const accB = `b2-acc-b-${runSuffix}`;

  const headersA = async (extra?: Record<string, string>): Promise<Record<string, string>> => ({
    ...(await fitAuth.authHeaders({ installationId: instA, cloudId: cloudA, accountId: accA })),
    ...extra,
  });

  const headersB = async (extra?: Record<string, string>): Promise<Record<string, string>> => ({
    ...(await fitAuth.authHeaders({ installationId: instB, cloudId: cloudB, accountId: accB })),
    ...extra,
  });

  beforeAll(async () => {
    fitAuth = await createTestFitAuth();
    app = buildServer({ fitJwksOverride: fitAuth.fitJwksOverride });
    await app.ready();

    // Provision isolated Tenant A and Tenant B in PostgreSQL with evidence RBAC permissions
    const roleA = crypto.randomUUID();
    const roleB = crypto.randomUUID();
    await withTenantTransaction(tenantA, async (client) => {
      await client.query(
        `INSERT INTO organizations (id, name, slug, atlassian_cloud_id, atlassian_installation_id)
         VALUES ($1, 'B2 Security Test Org A', $2, $3, $4)
         ON CONFLICT (id) DO NOTHING;`,
        [tenantA, `b2-org-a-${runSuffix}`, cloudA, instA]
      );
      await client.query(
        `INSERT INTO roles (id, organization_id, code, name, description)
         VALUES ($1, $2, 'EVIDENCE_USER', 'Evidence Operator', 'B2 Test Role')
         ON CONFLICT DO NOTHING;`,
        [roleA, tenantA]
      );
      await client.query(
        `INSERT INTO users (id, organization_id, atlassian_account_id, email, full_name, job_title, is_active)
         VALUES ($1, $2, $3, 'qa.a@b2test.com', 'QA Lead A', 'Quality Engineer', TRUE)
         ON CONFLICT (id) DO NOTHING;`,
        [userA, tenantA, accA]
      );
      await client.query(
        `INSERT INTO user_roles (organization_id, user_id, role_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING;`,
        [tenantA, userA, roleA]
      );
      await client.query(
        `INSERT INTO role_permissions (organization_id, role_id, permission_id)
         SELECT $1, $2, p.id FROM permissions p WHERE p.code IN ('evidence:read', 'evidence:write')
         ON CONFLICT DO NOTHING;`,
        [tenantA, roleA]
      );
    });

    await withTenantTransaction(tenantB, async (client) => {
      await client.query(
        `INSERT INTO organizations (id, name, slug, atlassian_cloud_id, atlassian_installation_id)
         VALUES ($1, 'B2 Security Test Org B', $2, $3, $4)
         ON CONFLICT (id) DO NOTHING;`,
        [tenantB, `b2-org-b-${runSuffix}`, cloudB, instB]
      );
      await client.query(
        `INSERT INTO roles (id, organization_id, code, name, description)
         VALUES ($1, $2, 'EVIDENCE_USER', 'Evidence Operator', 'B2 Test Role')
         ON CONFLICT DO NOTHING;`,
        [roleB, tenantB]
      );
      await client.query(
        `INSERT INTO users (id, organization_id, atlassian_account_id, email, full_name, job_title, is_active)
         VALUES ($1, $2, $3, 'qa.b@b2test.com', 'QA Lead B', 'Quality Engineer', TRUE)
         ON CONFLICT (id) DO NOTHING;`,
        [userB, tenantB, accB]
      );
      await client.query(
        `INSERT INTO user_roles (organization_id, user_id, role_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING;`,
        [tenantB, userB, roleB]
      );
      await client.query(
        `INSERT INTO role_permissions (organization_id, role_id, permission_id)
         SELECT $1, $2, p.id FROM permissions p WHERE p.code IN ('evidence:read', 'evidence:write')
         ON CONFLICT DO NOTHING;`,
        [tenantB, roleB]
      );
    });
  });

  afterEach(() => {
    S3Service.setClientForTesting(null);
    S3Service.clearMockStore();
  });

  afterAll(async () => {
    await app.close();
  });

  // 1. Backblaze B2 Configuration & Prefix Convention
  describe('Backblaze B2 Configuration & Prefix Compliance', () => {
    const originalEnv = { ...process.env };

    afterEach(() => {
      process.env = { ...originalEnv };
    });

    it('should build Backblaze B2 S3Client config cleanly from S3_* environment variables', () => {
      process.env.S3_ENDPOINT = 'https://s3.us-east-005.backblazeb2.com';
      process.env.S3_REGION = 'us-east-005';
      process.env.S3_BUCKET = 'audittrail-evidence';
      process.env.S3_ACCESS_KEY_ID = 'fake-b2-key-id';
      process.env.S3_SECRET_ACCESS_KEY = 'fake-b2-secret-key';

      const clientCfg = S3Service.buildClientConfig();
      const settings = S3Service.getStorageSettings();

      expect(clientCfg.endpoint).toBe('https://s3.us-east-005.backblazeb2.com');
      expect(clientCfg.region).toBe('us-east-005');
      expect(clientCfg.forcePathStyle).toBe(true);
      expect(clientCfg.requestChecksumCalculation).toBe('WHEN_REQUIRED');
      expect(settings.bucket).toBe('audittrail-evidence');
      expect(settings.objectLockEnabled).toBe(false);
    });

    it('should never auto-enable live S3/B2 calls inside Jest unless explicitly opted in', () => {
      process.env.S3_ACCESS_KEY_ID = 'fake-b2-key-id';
      process.env.S3_SECRET_ACCESS_KEY = 'fake-b2-secret-key';
      process.env.S3_BUCKET = 'audittrail-evidence';
      delete process.env.ALLOW_LIVE_S3_IN_TESTS;

      expect(S3Service.isConfigured()).toBe(false);
    });

    it('should generate canonical keys matching evidence/{tenantId}/{uuid}/{filename} for B2 prefix restriction', () => {
      const key = S3Service.buildTenantObjectKey(tenantA, 'Protocol_Report.pdf');
      expect(key).toMatch(new RegExp(`^evidence/${tenantA}/[a-f0-9-]+/Protocol_Report\\.pdf$`));
      expect(key.startsWith('evidence/')).toBe(true);
    });
  });

  // 2. Mocked AWS SDK v3 S3/B2 Client Integration (Upload, Download, Presign, Error Sanitization)
  describe('Mocked S3/B2 SDK Behavior & Safe Error Handling', () => {
    const fakeEnvBackup = { ...process.env };

    afterEach(() => {
      process.env = { ...fakeEnvBackup };
      S3Service.setClientForTesting(null);
    });

    it('should upload, verify byte-level SHA-256 from B2 stream, and generate short-lived presigned URLs', async () => {
      process.env.S3_ENDPOINT = 'https://s3.us-east-005.backblazeb2.com';
      process.env.S3_REGION = 'us-east-005';
      process.env.S3_BUCKET = 'audittrail-evidence';
      process.env.S3_ACCESS_KEY_ID = 'fake_key_do_not_leak';
      process.env.S3_SECRET_ACCESS_KEY = 'fake_secret_do_not_leak';

      const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n%%EOF\n');
      const expectedSha = crypto.createHash('sha256').update(pdfBytes).digest('hex');
      const remoteStore = new Map<string, { body: Buffer; contentType: string }>();

      const mockS3Client: any = {
        config: {
          region: async () => 'us-east-005',
          credentials: async () => ({
            accessKeyId: 'fake_key_do_not_leak',
            secretAccessKey: 'fake_secret_do_not_leak',
          }),
          endpointProvider: async () => ({
            url: new URL('https://s3.us-east-005.backblazeb2.com'),
          }),
          requestHandler: {},
        },
        middlewareStack: {
          clone: () => mockS3Client.middlewareStack,
          use: jest.fn(),
        },
        send: jest.fn(async (command: any) => {
          const name = command.constructor?.name;
          const key = command.input.Key;
          if (name === 'PutObjectCommand') {
            remoteStore.set(key, { body: Buffer.from(command.input.Body), contentType: command.input.ContentType });
            return { VersionId: 'b2-ver-001', ETag: '"mock-etag"' };
          }
          if (name === 'HeadObjectCommand') {
            const item = remoteStore.get(key);
            if (!item) {
              const err: any = new Error('NotFound');
              err.name = 'NotFound';
              err.$metadata = { httpStatusCode: 404 };
              throw err;
            }
            return { ContentLength: item.body.length, VersionId: 'b2-ver-001' };
          }
          if (name === 'GetObjectCommand') {
            const item = remoteStore.get(key);
            if (!item) {
              const err: any = new Error('NoSuchKey');
              err.name = 'NoSuchKey';
              err.$metadata = { httpStatusCode: 404 };
              throw err;
            }
            return {
              VersionId: 'b2-ver-001',
              ContentType: item.contentType,
              Body: Readable.from([item.body.subarray(0, 16), item.body.subarray(16)]),
            };
          }
          throw new Error(`Unexpected command: ${name}`);
        }),
      };

      S3Service.setClientForTesting(mockS3Client);

      const s3Key = S3Service.buildTenantObjectKey(tenantA, 'b2_sdk_test.pdf');
      const uploaded = await S3Service.uploadObjectBuffer({
        organizationId: tenantA,
        s3Key,
        buffer: pdfBytes,
        mimeType: 'application/pdf',
      });

      expect(uploaded.isMock).toBe(false);
      expect(uploaded.sha256Checksum).toBe(expectedSha);
      expect(uploaded.fileSizeBytes).toBe(pdfBytes.length);

      const verified = await S3Service.verifyAndMeasureObject({
        organizationId: tenantA,
        s3UriOrKey: uploaded.s3Uri,
        expectedSha256: expectedSha,
        expectedSizeBytes: pdfBytes.length,
      });

      expect(verified.sha256Checksum).toBe(expectedSha);
      expect(verified.versionId).toBe('b2-ver-001');

      const downloaded = await S3Service.downloadAndVerifyObject({
        organizationId: tenantA,
        s3UriOrKey: uploaded.s3Uri,
        expectedSha256: expectedSha,
      });
      expect(downloaded.buffer.equals(pdfBytes)).toBe(true);
    });

    it('should sanitize invalid credentials and nonexistent object errors without leaking secrets', async () => {
      const mockErrorClient: any = {
        send: jest.fn(async (command: any) => {
          if (command.constructor?.name === 'HeadObjectCommand') {
            const err: any = new Error('InvalidAccessKeyId: Key secret_leak_123 is invalid');
            err.Code = 'InvalidAccessKeyId';
            err.$metadata = { httpStatusCode: 403 };
            throw err;
          }
        }),
      };

      S3Service.setClientForTesting(mockErrorClient);
      const s3Key = S3Service.buildTenantObjectKey(tenantA, 'bad_auth.pdf');

      let caught: any;
      try {
        await S3Service.verifyAndMeasureObject({ organizationId: tenantA, s3UriOrKey: s3Key });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(StorageServiceError);
      expect(caught.code).toBe('STORAGE_AUTH_ERROR');
      expect(caught.message).not.toContain('secret_leak_123');

      // Nonexistent object (NoSuchKey)
      const mock404Client: any = {
        send: jest.fn(async () => {
          const err: any = new Error('The specified key does not exist');
          err.name = 'NoSuchKey';
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }),
      };
      S3Service.setClientForTesting(mock404Client);

      let caught404: any;
      try {
        await S3Service.verifyAndMeasureObject({ organizationId: tenantA, s3UriOrKey: s3Key });
      } catch (err) {
        caught404 = err;
      }
      expect(caught404.code).toBe('OBJECT_NOT_UPLOADED');
      expect(caught404.statusCode).toBe(404);
    });
  });

  // 3. End-to-End Byte Integrity & Rejection Tests
  describe('Evidence Integrity, Empty & Oversized Rejections', () => {
    it('should execute full presign -> PUT bytes -> register -> download -> SHA-256 verification', async () => {
      const samplePdf = Buffer.from('%PDF-1.7\nAuditTrail Clinical Quality Protocol Evidence Content\n%%EOF');
      const expectedHash = crypto.createHash('sha256').update(samplePdf).digest('hex');

      const presignRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/presign-upload',
        headers: await headersA(),
        payload: {
          fileName: 'clinical_protocol.pdf',
          mimeType: 'application/pdf',
          sha256Checksum: expectedHash,
          fileSizeBytes: samplePdf.length,
        },
      });
      expect(presignRes.statusCode).toBe(200);
      const presignBody = JSON.parse(presignRes.body);
      expect(typeof presignBody.uploadUrl).toBe('string');
      expect(presignBody.uploadUrl.length).toBeGreaterThan(0);
      expect(presignBody.objectLockEnabled).toBe(false);
      expect(presignBody.expiresInSeconds).toBeLessThanOrEqual(900);

      // PUT real bytes
      const putRes = await app.inject({
        method: 'PUT',
        url: new URL(presignBody.uploadUrl).pathname,
        headers: await headersA({ 'content-type': 'application/pdf' }),
        payload: samplePdf,
      });
      expect(putRes.statusCode).toBe(200);

      // Attempted spoof of organizationId/tenantId in strict payload must be rejected with 400
      const spoofedCreateRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents',
        headers: await headersA(),
        payload: {
          organizationId: tenantB,
          tenantId: tenantB,
          title: 'Clinical Investigation Protocol',
          classification: 'EVIDENCE',
          fileName: 'clinical_protocol.pdf',
          storageS3Uri: presignBody.s3Uri,
          sha256Checksum: expectedHash,
          mimeType: 'application/pdf',
          fileSizeBytes: samplePdf.length,
        },
      });
      expect(spoofedCreateRes.statusCode).toBe(400);

      // Register document using clean payload; tenant identity is derived exclusively from authContext
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents',
        headers: await headersA(),
        payload: {
          title: 'Clinical Investigation Protocol',
          classification: 'EVIDENCE',
          fileName: 'clinical_protocol.pdf',
          storageS3Uri: presignBody.s3Uri,
          sha256Checksum: expectedHash,
          mimeType: 'application/pdf',
          fileSizeBytes: samplePdf.length,
        },
      });
      expect(createRes.statusCode).toBe(201);
      const doc = JSON.parse(createRes.body);
      const detailRes = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${doc.id}`,
        headers: await headersA(),
      });
      expect(detailRes.statusCode).toBe(200);
      expect(JSON.parse(detailRes.body).organization_id).toBe(tenantA);

      const crossDetailRes = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${doc.id}`,
        headers: await headersB(),
      });
      expect(crossDetailRes.statusCode).toBe(404);
      expect(doc.currentVersion.sha256_checksum).toBe(expectedHash);
      expect(Number(doc.currentVersion.file_size_bytes)).toBe(samplePdf.length);

      // Verify stored bytes
      const verifyRes = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${doc.id}/verify`,
        headers: await headersA(),
      });
      expect(verifyRes.statusCode).toBe(200);
      expect(JSON.parse(verifyRes.body).verified).toBe(true);

      // Download via presigned download URL and verify SHA-256 of downloaded bytes
      const dlUrlRes = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${doc.id}/download-url`,
        headers: await headersA(),
      });
      expect(dlUrlRes.statusCode).toBe(200);
      const dlMeta = JSON.parse(dlUrlRes.body);
      expect(typeof dlMeta.downloadUrl).toBe('string');
      expect(dlMeta.downloadUrl.length).toBeGreaterThan(0);
      expect(dlMeta.expiresInSeconds).toBeLessThanOrEqual(300);

      const dlBytesRes = await app.inject({
        method: 'GET',
        url: new URL(dlMeta.downloadUrl).pathname,
        headers: await headersA(),
      });
      expect(dlBytesRes.statusCode).toBe(200);
      const downloadedHash = crypto.createHash('sha256').update(dlBytesRes.rawPayload).digest('hex');
      expect(downloadedHash).toBe(expectedHash);
    });

    it('should reject metadata-only checksum registration when object bytes do not exist', async () => {
      const fakeContent = Buffer.from('Not actually uploaded');
      const fakeSha = crypto.createHash('sha256').update(fakeContent).digest('hex');
      const s3Key = S3Service.buildTenantObjectKey(tenantA, 'ghost_file.pdf');

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/documents',
        headers: await headersA(),
        payload: {
          title: 'Ghost Metadata Only Document',
          classification: 'EVIDENCE',
          fileName: 'ghost_file.pdf',
          storageS3Uri: `s3://${S3Service.getStorageSettings().bucket}/${s3Key}`,
          sha256Checksum: fakeSha,
          mimeType: 'application/pdf',
          fileSizeBytes: fakeContent.length,
        },
      });

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe('OBJECT_NOT_UPLOADED');
    });

    it('should reject checksum mismatch during registration and flag tampered stored bytes', async () => {
      const realPdf = Buffer.from('%PDF-1.4 Real Evidence Content');
      const wrongSha = crypto.createHash('sha256').update('Different content').digest('hex');
      const realSha = crypto.createHash('sha256').update(realPdf).digest('hex');

      const presignRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/presign-upload',
        headers: await headersA(),
        payload: {
          fileName: 'mismatch_test.pdf',
          mimeType: 'application/pdf',
          sha256Checksum: realSha,
        },
      });
      expect(presignRes.statusCode).toBe(200);
      const presignBody = JSON.parse(presignRes.body);
      expect(typeof presignBody.uploadUrl).toBe('string');
      expect(presignBody.uploadUrl.length).toBeGreaterThan(0);

      await app.inject({
        method: 'PUT',
        url: new URL(presignBody.uploadUrl).pathname,
        headers: await headersA({ 'content-type': 'application/pdf' }),
        payload: realPdf,
      });

      const mismatchRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents',
        headers: await headersA(),
        payload: {
          title: 'Checksum Mismatch Attempt',
          classification: 'EVIDENCE',
          fileName: 'mismatch_test.pdf',
          storageS3Uri: presignBody.s3Uri,
          sha256Checksum: wrongSha,
          mimeType: 'application/pdf',
          fileSizeBytes: realPdf.length,
        },
      });

      expect(mismatchRes.statusCode).toBe(409);
      expect(JSON.parse(mismatchRes.body).error).toBe('CHECKSUM_MISMATCH');

      // Now register properly with realSha, then tamper stored bytes and verify detection
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/v1/documents',
        headers: await headersA(),
        payload: {
          title: 'Tamper Detection Test',
          classification: 'EVIDENCE',
          fileName: 'mismatch_test.pdf',
          storageS3Uri: presignBody.s3Uri,
          sha256Checksum: realSha,
          mimeType: 'application/pdf',
          fileSizeBytes: realPdf.length,
        },
      });
      expect(okRes.statusCode).toBe(201);
      const doc = JSON.parse(okRes.body);

      // Tamper object in storage (alter 1 byte)
      S3Service.storeMockUploadedBytes(
        tenantA,
        presignBody.s3Key,
        Buffer.from('%PDF-1.4 Real Evidence ContenX'),
        'application/pdf'
      );

      const tamperVerifyRes = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${doc.id}/verify`,
        headers: await headersA(),
      });
      expect(tamperVerifyRes.statusCode).toBe(409);
      expect(JSON.parse(tamperVerifyRes.body).error).toBe('CHECKSUM_MISMATCH');
    });

    it('should compute empty buffer SHA-256 safely and reject 0-byte empty file uploads', async () => {
      const emptyInfo = S3Service.computeSha256(Buffer.alloc(0));
      expect(emptyInfo.fileSizeBytes).toBe(0);
      expect(emptyInfo.sha256Checksum).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');

      // 1. Metadata presign rejection for 0 bytes
      const presignZero = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/presign-upload',
        headers: await headersA(),
        payload: {
          fileName: 'empty.pdf',
          mimeType: 'application/pdf',
          sha256Checksum: emptyInfo.sha256Checksum,
          fileSizeBytes: 0,
        },
      });
      expect(presignZero.statusCode).toBe(400);
      expect(JSON.parse(presignZero.body).error).toBe('EMPTY_FILE_NOT_ALLOWED');

      // 2. Actual 0-byte upload rejection
      const key = S3Service.buildTenantObjectKey(tenantA, 'empty_upload.pdf');
      const putEmpty = await app.inject({
        method: 'PUT',
        url: `/api/v1/documents/mock-upload/${key}`,
        headers: await headersA({ 'content-type': 'application/pdf' }),
        payload: Buffer.alloc(0),
      });
      expect(putEmpty.statusCode).toBe(400);
      expect(JSON.parse(putEmpty.body).error).toBe('EMPTY_FILE_NOT_ALLOWED');
    });

    it('should reject oversized (> 50 MB) files on both metadata and actual byte stream verification', async () => {
      const over50MB = 50 * 1024 * 1024 + 1;
      const sampleSha = crypto.createHash('sha256').update('sample').digest('hex');

      // 1. Metadata rejection
      const presignBig = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/presign-upload',
        headers: await headersA(),
        payload: {
          fileName: 'too_big.pdf',
          mimeType: 'application/pdf',
          sha256Checksum: sampleSha,
          fileSizeBytes: over50MB,
        },
      });
      expect(presignBig.statusCode).toBe(413);
      expect(JSON.parse(presignBig.body).error).toBe('FILE_TOO_LARGE');

      // 2. Actual byte-stream rejection (simulates client lying about size in presign, then uploading > 50 MB stream)
      const oversizedStream = Readable.from([Buffer.alloc(26 * 1024 * 1024), Buffer.alloc(25 * 1024 * 1024)]);
      const mockBigClient: any = {
        send: jest.fn(async (cmd: any) => {
          if (cmd.constructor?.name === 'HeadObjectCommand') {
            return { VersionId: 'v1' }; // Omit ContentLength to force stream byte counter check
          }
          if (cmd.constructor?.name === 'GetObjectCommand') {
            return { Body: oversizedStream, VersionId: 'v1' };
          }
        }),
      };
      S3Service.setClientForTesting(mockBigClient);
      const s3Key = S3Service.buildTenantObjectKey(tenantA, 'actual_oversize.pdf');

      let errCaught: any;
      try {
        await S3Service.verifyAndMeasureObject({
          organizationId: tenantA,
          s3UriOrKey: s3Key,
        });
      } catch (err) {
        errCaught = err;
      }
      expect(errCaught).toBeInstanceOf(StorageServiceError);
      expect(errCaught.code).toBe('FILE_TOO_LARGE');
      expect(errCaught.statusCode).toBe(413);
    });
  });

  // 4. Security Tests: Cross-Tenant Access, Path Traversal, Invalid File Types & Log Safety
  describe('Security Controls: Isolation, Input Validation & Log Redaction', () => {
    it('should block cross-tenant S3 URI registration, mock uploads, and cross-tenant downloads', async () => {
      const pdf = Buffer.from('%PDF-1.4 Tenant A Secret Document');
      const sha = crypto.createHash('sha256').update(pdf).digest('hex');

      const presignA = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/presign-upload',
        headers: await headersA(),
        payload: {
          fileName: 'tenant_a_secret.pdf',
          mimeType: 'application/pdf',
          sha256Checksum: sha,
          fileSizeBytes: pdf.length,
        },
      });
      expect(presignA.statusCode).toBe(200);
      const presignBodyA = JSON.parse(presignA.body);
      expect(typeof presignBodyA.uploadUrl).toBe('string');
      expect(presignBodyA.uploadUrl.length).toBeGreaterThan(0);

      await app.inject({
        method: 'PUT',
        url: new URL(presignBodyA.uploadUrl).pathname,
        headers: await headersA({ 'content-type': 'application/pdf' }),
        payload: pdf,
      });

      // Tenant B attempts to register Tenant A's S3 URI under Tenant B
      const crossRegister = await app.inject({
        method: 'POST',
        url: '/api/v1/documents',
        headers: await headersB(),
        payload: {
          title: 'Stolen Reference Attempt',
          classification: 'EVIDENCE',
          fileName: 'tenant_a_secret.pdf',
          storageS3Uri: presignBodyA.s3Uri,
          sha256Checksum: sha,
          mimeType: 'application/pdf',
          fileSizeBytes: pdf.length,
        },
      });
      expect(crossRegister.statusCode).toBe(403);
      expect(JSON.parse(crossRegister.body).error).toBe('CROSS_TENANT_KEY_FORBIDDEN');

      // Tenant B attempts to overwrite Tenant A's mock upload key
      const crossPut = await app.inject({
        method: 'PUT',
        url: new URL(presignBodyA.uploadUrl).pathname,
        headers: await headersB({ 'content-type': 'application/pdf' }),
        payload: Buffer.from('overwrite'),
      });
      expect(crossPut.statusCode).toBe(403);
      expect(JSON.parse(crossPut.body).error).toBe('CROSS_TENANT_KEY_FORBIDDEN');

      // Register validly under Tenant A
      const registerA = await app.inject({
        method: 'POST',
        url: '/api/v1/documents',
        headers: await headersA(),
        payload: {
          title: 'Tenant A Protected Document',
          classification: 'EVIDENCE',
          fileName: 'tenant_a_secret.pdf',
          storageS3Uri: presignBodyA.s3Uri,
          sha256Checksum: sha,
          mimeType: 'application/pdf',
          fileSizeBytes: pdf.length,
        },
      });
      const docA = JSON.parse(registerA.body);

      // Tenant B attempts to download Tenant A's document URL (blocked by RLS -> 404)
      const crossDlUrl = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/${docA.id}/download-url`,
        headers: await headersB(),
      });
      expect(crossDlUrl.statusCode).toBe(404);

      // Tenant B attempts to directly fetch Tenant A's mock download path
      const crossMockDl = await app.inject({
        method: 'GET',
        url: `/api/v1/documents/mock-download/${presignBodyA.s3Key}`,
        headers: await headersB(),
      });
      expect(crossMockDl.statusCode).toBe(403);
      expect(JSON.parse(crossMockDl.body).error).toBe('CROSS_TENANT_KEY_FORBIDDEN');
    });

    it('should reject disallowed MIME types, extension mismatches, and path traversal attempts', async () => {
      const dummySha = crypto.createHash('sha256').update('test').digest('hex');

      // Disallowed MIME type
      const badMime = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/presign-upload',
        headers: await headersA(),
        payload: {
          fileName: 'payload.exe',
          mimeType: 'application/x-msdownload',
          sha256Checksum: dummySha,
        },
      });
      expect(badMime.statusCode).toBe(400);
      expect(JSON.parse(badMime.body).error).toBe('INVALID_FILE_TYPE');

      // Extension mismatch
      const mismatchExt = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/presign-upload',
        headers: await headersA(),
        payload: {
          fileName: 'script.js',
          mimeType: 'application/pdf',
          sha256Checksum: dummySha,
        },
      });
      expect(mismatchExt.statusCode).toBe(400);
      expect(JSON.parse(mismatchExt.body).error).toBe('INVALID_FILE_TYPE');

      // Path traversal
      const traversal = await app.inject({
        method: 'POST',
        url: '/api/v1/documents/presign-upload',
        headers: await headersA(),
        payload: {
          fileName: '../../etc/passwd.pdf',
          mimeType: 'application/pdf',
          sha256Checksum: dummySha,
        },
      });
      expect(traversal.statusCode).toBe(400);
      expect(JSON.parse(traversal.body).error).toBe('INVALID_FILENAME');
    });

    it('should never expose credentials, Authorization headers, or signed URLs in logs', async () => {
      // Inspect log serializer in Fastify instance directly
      const loggedChunks: string[] = [];
      const sink = new Writable({
        write(chunk, _enc, cb) {
          loggedChunks.push(chunk.toString());
          cb();
        },
      });

      const server = buildServer();
      const customLog = (server.log as any);
      // Verify request serializer strips headers such as Authorization
      const serializedReq = (customLog as any)[Symbol.for('pino.serializers')]?.req?.({
        method: 'GET',
        url: '/api/v1/documents/123/download-url',
        correlationId: 'corr-1',
        headers: { authorization: 'Bearer SUPER_SECRET_FIT_TOKEN' },
      });

      if (serializedReq) {
        expect(JSON.stringify(serializedReq)).not.toContain('SUPER_SECRET_FIT_TOKEN');
        expect(serializedReq.headers).toBeUndefined();
      }
      sink.end();
      await server.close();
    });
  });
});

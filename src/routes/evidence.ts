import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { z } from 'zod';
import { AppEnvironment, config } from '../config';
import { requirePermission } from '../middleware/auth-rbac';
import {
  getRequestSourceIp,
  parseZodOrReply,
  validateUuidOrReply,
} from '../middleware/route-helpers';
import { withTenantTransaction } from '../middleware/tenant-context';
import { TenantTransactionRunner } from '../auth';
import { AuditService } from '../services/audit-service';
import {
  ALLOWED_EVIDENCE_MIME_TYPES,
  S3Service,
  StorageServiceError,
} from '../services/s3-service';

export interface EvidenceRoutesOptions {
  environment?: AppEnvironment;
  runInTenantTx?: TenantTransactionRunner;
}

const createDocumentSchema = z
  .object({
    documentCode: z.string().trim().min(2).max(100).optional(),
    title: z.string().trim().min(2).max(255),
    classification: z.enum([
      'EVIDENCE',
      'DHF_RECORD',
      'SOP',
      'AUDIT_PACKAGE',
      'VALIDATION_REPORT',
    ]),
    fileName: z.string().trim().min(1).max(255),
    storageS3Uri: z.string().trim().min(6).max(1024),
    sha256Checksum: z.string().trim().regex(/^[a-f0-9]{64}$/i).optional(),
    mimeType: z.string().trim().min(3).max(100),
    fileSizeBytes: z.number().int().positive().optional(),
    retentionExpirationDate: z.string().trim().min(8).max(40).optional(),
    attachedTo: z
      .object({
        entityType: z.enum([
          'INCIDENT',
          'INVESTIGATION',
          'CAPA',
          'ACTION',
          'EFFECTIVENESS_REVIEW',
        ]),
        entityId: z.string().uuid(),
      })
      .strict()
      .optional(),
  })
  .strict();

const addVersionSchema = z
  .object({
    fileName: z.string().trim().min(1).max(255),
    storageS3Uri: z.string().trim().min(6).max(1024),
    sha256Checksum: z.string().trim().regex(/^[a-f0-9]{64}$/i).optional(),
    mimeType: z.string().trim().min(3).max(100),
    fileSizeBytes: z.number().int().positive().optional(),
    retentionExpirationDate: z.string().trim().min(8).max(40).optional(),
    reasonForChange: z.string().trim().min(3).max(1000).optional(),
  })
  .strict();

const presignUploadSchema = z
  .object({
    fileName: z.string().trim().min(1).max(255),
    mimeType: z.string().trim().min(3).max(100),
    sha256Checksum: z.string().trim().min(1).max(128),
    fileSizeBytes: z.number().int().min(0).optional(),
    retentionYears: z.number().int().min(1).max(100).optional(),
  })
  .strict();

function handleEvidenceError(err: unknown, reply: FastifyReply) {
  if (err instanceof StorageServiceError) {
    return reply.status(err.statusCode).send({
      statusCode: err.statusCode,
      error: err.code,
      message: err.message,
    });
  }
  throw err;
}

export async function evidenceRoutes(
  fastify: FastifyInstance,
  options: EvidenceRoutesOptions = {}
): Promise<void> {
  const effectiveEnvironment = options.environment ?? config.environment;
  const runInTenantTx = options.runInTenantTx ?? withTenantTransaction;
  const allowMockEndpoints =
    effectiveEnvironment === 'development' || effectiveEnvironment === 'test';

  // POST /api/v1/documents - Verify uploaded object bytes and register controlled document
  fastify.post(
    '/documents',
    { preHandler: requirePermission('evidence:write') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const uploaderId = req.authContext!.actorId;
      const body = parseZodOrReply(createDocumentSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        S3Service.validateFileMetadata({
          fileName: body.fileName,
          mimeType: body.mimeType,
          fileSizeBytes: body.fileSizeBytes,
          sha256Checksum: body.sha256Checksum,
        });

        const verified = await S3Service.verifyAndMeasureObject({
          organizationId: orgId,
          s3UriOrKey: body.storageS3Uri,
          expectedSha256: body.sha256Checksum,
          expectedSizeBytes: body.fileSizeBytes,
          expectedMimeType: body.mimeType,
          requireActiveBucket: true,
        });

        const result = await withTenantTransaction(orgId, async (client) => {
          if (body.attachedTo) {
            const targetTable =
              body.attachedTo.entityType === 'INCIDENT'
                ? 'incidents'
                : body.attachedTo.entityType === 'INVESTIGATION'
                ? 'investigations'
                : body.attachedTo.entityType === 'CAPA'
                ? 'capas'
                : body.attachedTo.entityType === 'ACTION'
                ? 'capa_actions'
                : 'capa_effectiveness_reviews';
            const checkRes = await client.query(
              `SELECT id FROM ${targetTable} WHERE organization_id = $1 AND id = $2;`,
              [orgId, body.attachedTo.entityId]
            );
            if (checkRes.rows.length === 0) {
              throw new StorageServiceError(
                'TARGET_ENTITY_NOT_FOUND',
                `Target ${body.attachedTo.entityType} record not found in organization`,
                404
              );
            }
          }

          let docCode = body.documentCode;
          if (!docCode) {
            const countRes = await client.query(
              'SELECT count(*) FROM documents WHERE organization_id = $1;',
              [orgId]
            );
            const count = parseInt(countRes.rows[0].count, 10) + 1;
            docCode = `DOC-${new Date().getFullYear()}-${count.toString().padStart(4, '0')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
          }

          const insertDocSql = `
            INSERT INTO documents (
              organization_id, document_code, title, classification, current_version_number, is_locked
            ) VALUES ($1, $2, $3, $4, 1, TRUE)
            RETURNING id, document_code, title, classification, current_version_number, created_at;
          `;
          const docRes = await client.query(insertDocSql, [
            orgId,
            docCode,
            body.title,
            body.classification,
          ]);
          const doc = docRes.rows[0];

          const retentionDate =
            body.retentionExpirationDate ||
            new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000).toISOString().split('T')[0];

          const insertVerSql = `
            INSERT INTO document_versions (
              organization_id, document_id, version_number, file_name, storage_s3_uri,
              s3_version_id, sha256_checksum, mime_type, file_size_bytes, virus_scan_status,
              retention_expiration_date, uploaded_by_id
            ) VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, 'SCANNING', $9, $10)
            RETURNING id, version_number, file_name, sha256_checksum, file_size_bytes,
                      s3_version_id, virus_scan_status, created_at;
          `;
          const verRes = await client.query(insertVerSql, [
            orgId,
            doc.id,
            body.fileName,
            verified.s3Uri,
            verified.versionId || null,
            verified.sha256Checksum,
            body.mimeType,
            verified.fileSizeBytes,
            retentionDate,
            uploaderId,
          ]);
          const ver = verRes.rows[0];

          await client.query(
            'UPDATE documents SET current_version_id = $3 WHERE organization_id = $1 AND id = $2;',
            [orgId, doc.id, ver.id]
          );

          if (body.attachedTo) {
            await client.query(
              `INSERT INTO entity_attachments (
                 organization_id, document_id, entity_type, entity_id
               ) VALUES ($1, $2, $3, $4);`,
              [orgId, doc.id, body.attachedTo.entityType, body.attachedTo.entityId]
            );
          }

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'documents',
            entityId: doc.id,
            action: 'INSERT',
            actorId: uploaderId,
            correlationId,
            reasonForChange: `Uploaded controlled document: ${doc.title} (${doc.document_code})`,
            afterState: {
              documentCode: doc.document_code,
              version: 1,
              sha256: verified.sha256Checksum,
              fileSizeBytes: verified.fileSizeBytes,
              storageKey: verified.s3Key,
              virusScanStatus: 'SCANNING',
            },
            ipAddress,
          });

          return {
            ...doc,
            currentVersion: ver,
            integrityVerified: true,
            storageWormEnabled: config.s3ObjectLockEnabled,
          };
        });

        return reply.status(201).send(result);
      } catch (err) {
        return handleEvidenceError(err, reply);
      }
    }
  );

  // GET /api/v1/documents/:id - Get document metadata and full version history
  fastify.get<{ Params: { id: string } }>(
    '/documents/:id',
    { preHandler: requirePermission('evidence:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const docId = req.params.id;
      if (!validateUuidOrReply(docId, 'documentId', reply)) {
        return;
      }

      const docData = await withTenantTransaction(orgId, async (client) => {
        const docRes = await client.query(
          `SELECT d.*, dv.file_name as active_file_name, dv.sha256_checksum as active_sha256,
                  dv.mime_type as active_mime_type, dv.storage_s3_uri as active_s3_uri,
                  dv.file_size_bytes as active_file_size_bytes,
                  dv.virus_scan_status as active_virus_scan_status
           FROM documents d
           LEFT JOIN document_versions dv ON d.organization_id = dv.organization_id AND d.current_version_id = dv.id
           WHERE d.organization_id = $1 AND d.id = $2;`,
          [orgId, docId]
        );

        if (docRes.rows.length === 0) {
          return null;
        }
        const doc = docRes.rows[0];

        const verRes = await client.query(
          `SELECT dv.*, u.full_name as uploaded_by_name
           FROM document_versions dv
           JOIN users u ON dv.organization_id = u.organization_id AND dv.uploaded_by_id = u.id
           WHERE dv.organization_id = $1 AND dv.document_id = $2
           ORDER BY dv.version_number DESC;`,
          [orgId, docId]
        );

        const attRes = await client.query(
          `SELECT ea.id, ea.entity_type, ea.entity_id, ea.created_at
           FROM entity_attachments ea
           WHERE ea.organization_id = $1 AND ea.document_id = $2;`,
          [orgId, docId]
        );

        return {
          ...doc,
          versions: verRes.rows,
          attachments: attRes.rows,
        };
      });

      if (!docData) {
        return reply.status(404).send({
          statusCode: 404,
          error: 'DOCUMENT_NOT_FOUND',
          message: 'Document not found',
        });
      }

      return reply.send(docData);
    }
  );

  // POST /api/v1/documents/:id/versions - Verify uploaded bytes and register new document version
  fastify.post<{ Params: { id: string } }>(
    '/documents/:id/versions',
    { preHandler: requirePermission('evidence:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const uploaderId = req.authContext!.actorId;
      const docId = req.params.id;
      if (!validateUuidOrReply(docId, 'documentId', reply)) {
        return;
      }

      const body = parseZodOrReply(addVersionSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        S3Service.validateFileMetadata({
          fileName: body.fileName,
          mimeType: body.mimeType,
          fileSizeBytes: body.fileSizeBytes,
          sha256Checksum: body.sha256Checksum,
        });

        const verified = await S3Service.verifyAndMeasureObject({
          organizationId: orgId,
          s3UriOrKey: body.storageS3Uri,
          expectedSha256: body.sha256Checksum,
          expectedSizeBytes: body.fileSizeBytes,
          expectedMimeType: body.mimeType,
          requireActiveBucket: true,
        });

        const result = await withTenantTransaction(orgId, async (client) => {
          const docRes = await client.query(
            `SELECT current_version_number, title, document_code
             FROM documents
             WHERE organization_id = $1 AND id = $2
             FOR UPDATE;`,
            [orgId, docId]
          );
          if (docRes.rows.length === 0) {
            throw new StorageServiceError('DOCUMENT_NOT_FOUND', 'Document not found', 404);
          }
          const nextVerNumber = docRes.rows[0].current_version_number + 1;

          const retentionDate =
            body.retentionExpirationDate ||
            new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000).toISOString().split('T')[0];

          const insertSql = `
            INSERT INTO document_versions (
              organization_id, document_id, version_number, file_name, storage_s3_uri,
              s3_version_id, sha256_checksum, mime_type, file_size_bytes, virus_scan_status,
              retention_expiration_date, uploaded_by_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'SCANNING', $10, $11)
            RETURNING *;
          `;
          const verRes = await client.query(insertSql, [
            orgId,
            docId,
            nextVerNumber,
            body.fileName,
            verified.s3Uri,
            verified.versionId || null,
            verified.sha256Checksum,
            body.mimeType,
            verified.fileSizeBytes,
            retentionDate,
            uploaderId,
          ]);
          const newVersion = verRes.rows[0];

          await client.query(
            `UPDATE documents
             SET current_version_number = $3, current_version_id = $4
             WHERE organization_id = $1 AND id = $2;`,
            [orgId, docId, nextVerNumber, newVersion.id]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'document_versions',
            entityId: newVersion.id,
            action: 'INSERT',
            actorId: uploaderId,
            correlationId,
            reasonForChange: body.reasonForChange || `Updated document to version ${nextVerNumber}`,
            afterState: {
              versionNumber: nextVerNumber,
              sha256: verified.sha256Checksum,
              fileSizeBytes: verified.fileSizeBytes,
              virusScanStatus: 'SCANNING',
            },
            ipAddress,
          });

          return newVersion;
        });

        return reply.status(201).send(result);
      } catch (err) {
        return handleEvidenceError(err, reply);
      }
    }
  );

  // POST /api/v1/documents/presign-upload - Generate short-lived tenant-scoped Presigned Upload URL
  fastify.post(
    '/documents/presign-upload',
    { preHandler: requirePermission('evidence:write') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const body = parseZodOrReply(presignUploadSchema, req.body, reply);
      if (!body) {
        return;
      }

      try {
        const presigned = await S3Service.generatePresignedUploadUrl({
          organizationId: orgId,
          fileName: body.fileName,
          mimeType: body.mimeType,
          sha256Checksum: body.sha256Checksum,
          fileSizeBytes: body.fileSizeBytes,
          retentionYears: body.retentionYears,
        });

        return reply.status(200).send(presigned);
      } catch (err) {
        return handleEvidenceError(err, reply);
      }
    }
  );

  // GET /api/v1/documents/:id/download-url - Generate short-lived authorized Presigned Download URL
  fastify.get<{ Params: { id: string } }>(
    '/documents/:id/download-url',
    { preHandler: requirePermission('evidence:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const docId = req.params.id;
      if (!validateUuidOrReply(docId, 'documentId', reply)) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await runInTenantTx(orgId, async (client) => {
          const queryRes = await client.query(
            `SELECT d.id, d.document_code, d.title, d.is_locked,
                    v.id as version_id, v.file_name, v.storage_s3_uri, v.sha256_checksum,
                    v.mime_type, v.file_size_bytes, v.virus_scan_status
             FROM documents d
             JOIN document_versions v ON d.organization_id = v.organization_id AND d.current_version_id = v.id
             WHERE d.organization_id = $1 AND d.id = $2;`,
            [orgId, docId]
          );

          if (queryRes.rows.length === 0) {
            throw new StorageServiceError('DOCUMENT_NOT_FOUND', 'Document not found', 404);
          }

          const doc = queryRes.rows[0];
          if (doc.virus_scan_status === 'INFECTED') {
            throw new StorageServiceError(
              'INFECTED_DOCUMENT_BLOCKED',
              'Download blocked: document failed malware screening',
              403
            );
          }

          if (
            (effectiveEnvironment === 'production' || effectiveEnvironment === 'staging') &&
            doc.virus_scan_status !== 'CLEAN'
          ) {
            throw new StorageServiceError(
              'SCAN_VERIFICATION_REQUIRED',
              'Download blocked: document has not passed verified malware scanning',
              403
            );
          }

          const presigned = await S3Service.generatePresignedDownloadUrl({
            organizationId: orgId,
            s3UriOrKey: doc.storage_s3_uri,
            fileName: doc.file_name,
          });

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'documents',
            entityId: doc.id,
            action: 'UPDATE',
            actorId,
            correlationId,
            reasonForChange: 'Generated presigned evidence download URL',
            afterState: {
              versionId: doc.version_id,
              s3Key: presigned.s3Key,
              virusScanStatus: doc.virus_scan_status,
            },
            ipAddress,
          });

          return {
            documentId: doc.id,
            documentCode: doc.document_code,
            title: doc.title,
            fileName: doc.file_name,
            mimeType: doc.mime_type,
            fileSizeBytes: Number(doc.file_size_bytes),
            sha256Checksum: doc.sha256_checksum,
            virusScanStatus: doc.virus_scan_status,
            isLocked: doc.is_locked,
            storageWormEnabled: config.s3ObjectLockEnabled,
            ...presigned,
          };
        });

        return reply.status(200).send(result);
      } catch (err) {
        return handleEvidenceError(err, reply);
      }
    }
  );

  // GET /api/v1/documents/:id/verify - Verify live stored object bytes against PostgreSQL SHA-256 & size
  fastify.get<{ Params: { id: string } }>(
    '/documents/:id/verify',
    { preHandler: requirePermission('evidence:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const docId = req.params.id;
      if (!validateUuidOrReply(docId, 'documentId', reply)) {
        return;
      }

      try {
        const doc = await withTenantTransaction(orgId, async (client) => {
          const queryRes = await client.query(
            `SELECT d.id, d.document_code, v.storage_s3_uri, v.sha256_checksum, v.file_size_bytes
             FROM documents d
             JOIN document_versions v ON d.organization_id = v.organization_id AND d.current_version_id = v.id
             WHERE d.organization_id = $1 AND d.id = $2;`,
            [orgId, docId]
          );
          if (queryRes.rows.length === 0) {
            throw new StorageServiceError('DOCUMENT_NOT_FOUND', 'Document not found', 404);
          }
          return queryRes.rows[0];
        });

        const verified = await S3Service.verifyAndMeasureObject({
          organizationId: orgId,
          s3UriOrKey: doc.storage_s3_uri,
          expectedSha256: doc.sha256_checksum,
          expectedSizeBytes: Number(doc.file_size_bytes),
        });

        return reply.status(200).send({
          verified: true,
          documentId: doc.id,
          documentCode: doc.document_code,
          sha256Checksum: verified.sha256Checksum,
          fileSizeBytes: verified.fileSizeBytes,
          verifiedAt: verified.verifiedAt,
          isMock: verified.isMock,
        });
      } catch (err) {
        return handleEvidenceError(err, reply);
      }
    }
  );

  // Register local dev/test mock upload/download endpoints ONLY in development/test environments
  if (allowMockEndpoints) {
    fastify.register(async (mockUploadScope) => {
      mockUploadScope.removeAllContentTypeParsers();
      mockUploadScope.addContentTypeParser(
        '*',
        { parseAs: 'buffer', bodyLimit: 55 * 1024 * 1024 },
        (_req, payload: Buffer, done) => {
          done(null, payload);
        }
      );

      mockUploadScope.put<{ Params: { '*': string } }>(
        '/documents/mock-upload/*',
        { preHandler: requirePermission('evidence:write') },
        async (req, reply) => {
          const orgId = req.tenantOrganizationId!;
          const rawKey = req.params['*'];
          const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
          const rawCt = (req.headers['content-type'] as string) || '';
          const contentType = rawCt.split(';')[0].trim();

          try {
            const stored = S3Service.storeMockUploadedBytes(orgId, rawKey, buffer, contentType);
            return reply.status(200).send({
              status: 'UPLOADED_MOCK_S3',
              s3Key: stored.s3Key,
              sha256Checksum: stored.sha256Checksum,
              fileSizeBytes: stored.fileSizeBytes,
              timestamp: stored.verifiedAt,
            });
          } catch (err) {
            return handleEvidenceError(err, reply);
          }
        }
      );
    });

    fastify.get<{ Params: { '*': string } }>(
      '/documents/mock-download/*',
      { preHandler: requirePermission('evidence:read') },
      async (req, reply) => {
        const orgId = req.tenantOrganizationId!;
        const rawKey = req.params['*'];

        try {
          const mockObj = S3Service.getMockObject(orgId, rawKey);
          if (!mockObj) {
            return reply.status(404).send({
              statusCode: 404,
              error: 'OBJECT_NOT_FOUND',
              message: 'Simulated storage object not found',
            });
          }

          const { sha256Checksum } = S3Service.computeSha256(mockObj.buffer);
          const safeType = ALLOWED_EVIDENCE_MIME_TYPES[mockObj.contentType]
            ? mockObj.contentType
            : 'application/octet-stream';
          const safeFileName = (rawKey.split('/').pop() || 'evidence').replace(/["\\\r\n]/g, '_');

          reply.header('Content-Type', safeType);
          reply.header('Content-Disposition', `attachment; filename="${safeFileName}"`);
          reply.header('X-Content-Type-Options', 'nosniff');
          reply.header('X-Verified-SHA256', sha256Checksum);
          return reply.status(200).send(mockObj.buffer);
        } catch (err) {
          return handleEvidenceError(err, reply);
        }
      }
    );
  }
}

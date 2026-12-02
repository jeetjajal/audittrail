import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { PoolClient } from 'pg';
import { withTenantTransaction } from '../middleware/tenant-context';
import { AuditService } from '../services/audit-service';
import { S3Service, StorageServiceError } from '../services/s3-service';

interface PresignUploadBody {
  fileName: string;
  mimeType: string;
  sha256Checksum?: string;
  fileSizeBytes?: number;
  retentionYears?: number;
}

interface CreateDocumentBody {
  documentCode?: string;
  title: string;
  classification: 'EVIDENCE' | 'DHF_RECORD' | 'SOP' | 'AUDIT_PACKAGE' | 'VALIDATION_REPORT';
  fileName: string;
  storageS3Uri: string;
  sha256Checksum?: string;
  mimeType: string;
  fileSizeBytes?: number;
  retentionExpirationDate?: string;
  attachedTo?: {
    entityType: 'INCIDENT' | 'INVESTIGATION' | 'CAPA' | 'ACTION' | 'EFFECTIVENESS_REVIEW';
    entityId: string;
  };
}

interface AddVersionBody {
  fileName: string;
  storageS3Uri: string;
  sha256Checksum?: string;
  mimeType: string;
  fileSizeBytes?: number;
  retentionExpirationDate?: string;
  reasonForChange?: string;
}

async function resolveActiveUploaderId(
  client: PoolClient,
  orgId: string,
  accountId?: string
): Promise<string> {
  if (accountId) {
    const res = await client.query(
      `SELECT id FROM users
       WHERE organization_id = $1
         AND (id::text = $2 OR atlassian_account_id = $2)
         AND is_active = TRUE
       LIMIT 1;`,
      [orgId, accountId]
    );
    if (res.rows.length === 0) {
      throw new StorageServiceError(
        'UNAUTHORIZED_ACTOR',
        'Authenticated user is not an active member of this organization',
        403
      );
    }
    return res.rows[0].id;
  }

  const fallbackRes = await client.query(
    'SELECT id FROM users WHERE organization_id = $1 AND is_active = TRUE LIMIT 1;',
    [orgId]
  );
  const uploaderId = fallbackRes.rows[0]?.id;
  if (!uploaderId) {
    throw new StorageServiceError('NO_VALID_USER_IN_TENANT', 'No active user found in tenant', 403);
  }
  return uploaderId;
}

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

export async function evidenceRoutes(fastify: FastifyInstance): Promise<void> {
  // POST /api/v1/documents - Verify uploaded object bytes and register controlled document
  fastify.post('/documents', async (req: FastifyRequest<{ Body: CreateDocumentBody }>, reply: FastifyReply) => {
    const orgId = req.tenantOrganizationId!;
    const body = req.body;
    const correlationId = req.correlationId;

    try {
      S3Service.validateFileMetadata({
        fileName: body.fileName,
        mimeType: body.mimeType,
        fileSizeBytes: body.fileSizeBytes,
        sha256Checksum: body.sha256Checksum,
      });

      // Verify actual uploaded bytes in B2/S3 (or mock store) — rejects metadata-only bypasses
      const verified = await S3Service.verifyAndMeasureObject({
        organizationId: orgId,
        s3UriOrKey: body.storageS3Uri,
        expectedSha256: body.sha256Checksum,
        expectedSizeBytes: body.fileSizeBytes,
        requireActiveBucket: true,
      });

      const result = await withTenantTransaction(orgId, async (client) => {
        const uploaderId = await resolveActiveUploaderId(client, orgId, req.forgeContext?.accountId);

        let docCode = body.documentCode;
        if (!docCode) {
          const countRes = await client.query('SELECT count(*) FROM documents WHERE organization_id = $1;', [orgId]);
          const count = parseInt(countRes.rows[0].count, 10) + 1;
          docCode = `DOC-${new Date().getFullYear()}-${count.toString().padStart(4, '0')}`;
        }

        const insertDocSql = `
          INSERT INTO documents (
            organization_id, document_code, title, classification, current_version_number, is_locked
          ) VALUES ($1, $2, $3, $4, 1, TRUE)
          RETURNING id, document_code, title, classification, current_version_number, created_at;
        `;
        const docRes = await client.query(insertDocSql, [orgId, docCode, body.title, body.classification]);
        const doc = docRes.rows[0];

        const retentionDate =
          body.retentionExpirationDate ||
          new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000).toISOString().split('T')[0];

        const insertVerSql = `
          INSERT INTO document_versions (
            organization_id, document_id, version_number, file_name, storage_s3_uri,
            s3_version_id, sha256_checksum, mime_type, file_size_bytes, virus_scan_status,
            retention_expiration_date, uploaded_by_id
          ) VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, 'CLEAN', $9, $10)
          RETURNING id, version_number, file_name, sha256_checksum, file_size_bytes, s3_version_id, created_at;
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
          },
        });

        return { ...doc, currentVersion: ver, integrityVerified: true };
      });

      return reply.status(201).send(result);
    } catch (err) {
      return handleEvidenceError(err, reply);
    }
  });

  // GET /api/v1/documents/:id - Get document metadata and full version history
  fastify.get('/documents/:id', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const orgId = req.tenantOrganizationId!;
    const docId = req.params.id;

    const docData = await withTenantTransaction(orgId, async (client) => {
      const docRes = await client.query(
        `SELECT d.*, dv.file_name as active_file_name, dv.sha256_checksum as active_sha256,
                dv.mime_type as active_mime_type, dv.storage_s3_uri as active_s3_uri,
                dv.file_size_bytes as active_file_size_bytes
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
      return reply.status(404).send({ error: 'DOCUMENT_NOT_FOUND', message: 'Document not found' });
    }

    return reply.send(docData);
  });

  // POST /api/v1/documents/:id/versions - Verify uploaded bytes and register new document version
  fastify.post('/documents/:id/versions', async (req: FastifyRequest<{
    Params: { id: string };
    Body: AddVersionBody;
  }>, reply: FastifyReply) => {
    const orgId = req.tenantOrganizationId!;
    const docId = req.params.id;
    const body = req.body;
    const correlationId = req.correlationId;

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
        requireActiveBucket: true,
      });

      const result = await withTenantTransaction(orgId, async (client) => {
        const docRes = await client.query(
          'SELECT current_version_number, title, document_code FROM documents WHERE organization_id = $1 AND id = $2;',
          [orgId, docId]
        );
        if (docRes.rows.length === 0) {
          throw new StorageServiceError('DOCUMENT_NOT_FOUND', 'Document not found', 404);
        }
        const nextVerNumber = docRes.rows[0].current_version_number + 1;
        const uploaderId = await resolveActiveUploaderId(client, orgId, req.forgeContext?.accountId);

        const retentionDate =
          body.retentionExpirationDate ||
          new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000).toISOString().split('T')[0];

        const insertSql = `
          INSERT INTO document_versions (
            organization_id, document_id, version_number, file_name, storage_s3_uri,
            s3_version_id, sha256_checksum, mime_type, file_size_bytes, virus_scan_status,
            retention_expiration_date, uploaded_by_id
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'CLEAN', $10, $11)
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
          },
        });

        return newVersion;
      });

      return reply.status(201).send(result);
    } catch (err) {
      return handleEvidenceError(err, reply);
    }
  });

  // POST /api/v1/documents/presign-upload - Generate short-lived tenant-scoped Presigned Upload URL
  fastify.post('/documents/presign-upload', async (req: FastifyRequest<{ Body: PresignUploadBody }>, reply: FastifyReply) => {
    const orgId = req.tenantOrganizationId!;
    const body = req.body;

    if (!body?.fileName || !body?.mimeType || !body?.sha256Checksum) {
      return reply.status(400).send({
        error: 'INVALID_INPUT',
        message: 'fileName, mimeType, and sha256Checksum are mandatory for regulatory document presigning',
      });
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
  });

  // GET /api/v1/documents/:id/download-url - Generate short-lived authorized Presigned Download URL
  fastify.get('/documents/:id/download-url', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const orgId = req.tenantOrganizationId!;
    const docId = req.params.id;

    try {
      const result = await withTenantTransaction(orgId, async (client) => {
        const queryRes = await client.query(
          `SELECT d.id, d.document_code, d.title, d.is_locked,
                  v.file_name, v.storage_s3_uri, v.sha256_checksum, v.mime_type, v.file_size_bytes
           FROM documents d
           JOIN document_versions v ON d.organization_id = v.organization_id AND d.current_version_id = v.id
           WHERE d.organization_id = $1 AND d.id = $2;`,
          [orgId, docId]
        );

        if (queryRes.rows.length === 0) {
          throw new StorageServiceError('DOCUMENT_NOT_FOUND', 'Document not found', 404);
        }

        const doc = queryRes.rows[0];
        const presigned = await S3Service.generatePresignedDownloadUrl({
          organizationId: orgId,
          s3UriOrKey: doc.storage_s3_uri,
          fileName: doc.file_name,
        });

        return {
          documentId: doc.id,
          documentCode: doc.document_code,
          title: doc.title,
          fileName: doc.file_name,
          mimeType: doc.mime_type,
          fileSizeBytes: Number(doc.file_size_bytes),
          sha256Checksum: doc.sha256_checksum,
          isLocked: doc.is_locked,
          ...presigned,
        };
      });

      return reply.status(200).send(result);
    } catch (err) {
      return handleEvidenceError(err, reply);
    }
  });

  // GET /api/v1/documents/:id/verify - Verify live stored object bytes against PostgreSQL SHA-256 & size
  fastify.get('/documents/:id/verify', async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
    const orgId = req.tenantOrganizationId!;
    const docId = req.params.id;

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
  });

  // Scoped local dev/test mock upload receiver accepting raw binary payloads up to >50MB for size rejection
  fastify.register(async (mockUploadScope) => {
    mockUploadScope.removeAllContentTypeParsers();
    mockUploadScope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: 55 * 1024 * 1024 },
      (_req, payload: Buffer, done) => {
        done(null, payload);
      }
    );

    mockUploadScope.put('/documents/mock-upload/*', async (req: FastifyRequest<{ Params: { '*': string } }>, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const rawKey = req.params['*'];
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const contentType = (req.headers['content-type'] as string) || 'application/octet-stream';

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
    });
  });

  // Local mock download receiver streaming real verified bytes for the authenticated tenant
  fastify.get('/documents/mock-download/*', async (req: FastifyRequest<{ Params: { '*': string } }>, reply: FastifyReply) => {
    const orgId = req.tenantOrganizationId!;
    const rawKey = req.params['*'];

    try {
      const mockObj = S3Service.getMockObject(orgId, rawKey);
      if (!mockObj) {
        return reply.status(404).send({
          error: 'OBJECT_NOT_FOUND',
          message: 'Simulated storage object not found',
        });
      }

      const { sha256Checksum } = S3Service.computeSha256(mockObj.buffer);
      reply.header('Content-Type', mockObj.contentType);
      reply.header('X-Verified-SHA256', sha256Checksum);
      return reply.status(200).send(mockObj.buffer);
    } catch (err) {
      return handleEvidenceError(err, reply);
    }
  });
}

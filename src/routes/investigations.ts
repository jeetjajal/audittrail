import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requirePermission } from '../middleware/auth-rbac';
import {
  getRequestSourceIp,
  parseZodOrReply,
  sendSafeDomainError,
  validateUuidOrReply,
} from '../middleware/route-helpers';
import { withTenantTransaction } from '../middleware/tenant-context';
import { AuditService } from '../services/audit-service';

const addRootCauseSchema = z
  .object({
    statement: z.string().trim().min(5).max(4000),
    category: z.string().trim().min(2).max(100),
    verificationMethod: z.string().trim().min(3).max(2000),
    isVerified: z.boolean().optional(),
  })
  .strict();

const addFiveWhysSchema = z
  .object({
    stepNumber: z.number().int().min(1).max(20),
    whyQuestion: z.string().trim().min(3).max(2000),
    answer: z.string().trim().min(3).max(4000),
    evidenceDocumentId: z.string().uuid().optional(),
  })
  .strict();

const addFishboneSchema = z
  .object({
    category: z.enum(['MAN', 'MACHINE', 'MATERIAL', 'METHOD', 'MEASUREMENT', 'ENVIRONMENT']),
    factor: z.string().trim().min(2).max(2000),
    isPrimaryCause: z.boolean().optional(),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict();

const INVESTIGATION_DOMAIN_ERRORS = {
  INVESTIGATION_NOT_FOUND: {
    status: 404,
    code: 'INVESTIGATION_NOT_FOUND',
    message: 'Investigation not found',
  },
  DOCUMENT_NOT_FOUND: {
    status: 400,
    code: 'INVALID_INPUT',
    message: 'Referenced evidenceDocumentId does not exist in organization',
  },
};

export async function investigationRoutes(fastify: FastifyInstance): Promise<void> {
  // GET /api/v1/investigations/:id - Get full investigation workspace
  fastify.get<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('investigation:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const invId = req.params.id;
      if (!validateUuidOrReply(invId, 'investigationId', reply)) {
        return;
      }

      const data = await withTenantTransaction(orgId, async (client) => {
        const invRes = await client.query(
          `SELECT inv.*, u.full_name as lead_investigator_name, u.email as lead_investigator_email,
                  i.incident_number, i.title as incident_title, i.severity as incident_severity
           FROM investigations inv
           JOIN users u ON inv.organization_id = u.organization_id AND inv.lead_investigator_id = u.id
           JOIN incidents i ON inv.organization_id = i.organization_id AND inv.incident_id = i.id
           WHERE inv.organization_id = $1 AND inv.id = $2;`,
          [orgId, invId]
        );

        if (invRes.rows.length === 0) {
          return null;
        }
        const investigation = invRes.rows[0];

        const whysRes = await client.query(
          `SELECT id, step_number, why_question, answer, evidence_document_id, created_at
           FROM rca_five_whys
           WHERE organization_id = $1 AND investigation_id = $2
           ORDER BY step_number ASC;`,
          [orgId, invId]
        );

        const fishboneRes = await client.query(
          `SELECT id, category, factor, is_primary_cause, notes, created_at
           FROM rca_fishbone_nodes
           WHERE organization_id = $1 AND investigation_id = $2
           ORDER BY created_at ASC;`,
          [orgId, invId]
        );

        const causesRes = await client.query(
          `SELECT rc.*, u.full_name as verified_by_name
           FROM root_causes rc
           LEFT JOIN users u ON rc.organization_id = u.organization_id AND rc.verified_by_id = u.id
           WHERE rc.organization_id = $1 AND rc.investigation_id = $2
           ORDER BY rc.created_at ASC;`,
          [orgId, invId]
        );

        return {
          ...investigation,
          fiveWhys: whysRes.rows,
          fishboneNodes: fishboneRes.rows,
          rootCauses: causesRes.rows,
        };
      });

      if (!data) {
        return reply.status(404).send({
          statusCode: 404,
          error: 'INVESTIGATION_NOT_FOUND',
          message: 'Investigation not found',
        });
      }

      return reply.send(data);
    }
  );

  // POST /api/v1/investigations/:id/root-causes - Add root cause
  fastify.post<{ Params: { id: string } }>(
    '/:id/root-causes',
    { preHandler: requirePermission('investigation:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const invId = req.params.id;
      if (!validateUuidOrReply(invId, 'investigationId', reply)) {
        return;
      }

      const body = parseZodOrReply(addRootCauseSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const invRes = await client.query(
            'SELECT id, incident_id FROM investigations WHERE organization_id = $1 AND id = $2;',
            [orgId, invId]
          );
          if (invRes.rows.length === 0) {
            throw new Error('INVESTIGATION_NOT_FOUND');
          }

          const isVerified = body.isVerified || false;
          const insertSql = `
            INSERT INTO root_causes (
              organization_id, investigation_id, statement, category, verification_method,
              is_verified, verified_by_id, verified_at
            ) VALUES (
              $1, $2, $3, $4, $5,
              $6, $7, CASE WHEN $6 = TRUE THEN CURRENT_TIMESTAMP ELSE NULL END
            )
            RETURNING *;
          `;
          const rcRes = await client.query(insertSql, [
            orgId,
            invId,
            body.statement,
            body.category,
            body.verificationMethod,
            isVerified,
            isVerified ? actorId : null,
          ]);
          const rootCause = rcRes.rows[0];

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'root_causes',
            entityId: rootCause.id,
            action: 'INSERT',
            actorId,
            correlationId,
            reasonForChange: `Added root cause statement in category ${body.category}`,
            afterState: { statement: body.statement, category: body.category, isVerified },
            ipAddress,
          });

          return rootCause;
        });

        return reply.status(201).send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, INVESTIGATION_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/investigations/:id/five-whys - Add 5-Whys step
  fastify.post<{ Params: { id: string } }>(
    '/:id/five-whys',
    { preHandler: requirePermission('investigation:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const invId = req.params.id;
      if (!validateUuidOrReply(invId, 'investigationId', reply)) {
        return;
      }

      const body = parseZodOrReply(addFiveWhysSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const invRes = await client.query(
            'SELECT id FROM investigations WHERE organization_id = $1 AND id = $2;',
            [orgId, invId]
          );
          if (invRes.rows.length === 0) {
            throw new Error('INVESTIGATION_NOT_FOUND');
          }

          if (body.evidenceDocumentId) {
            const docRes = await client.query(
              'SELECT id FROM documents WHERE organization_id = $1 AND id = $2;',
              [orgId, body.evidenceDocumentId]
            );
            if (docRes.rows.length === 0) {
              throw new Error('DOCUMENT_NOT_FOUND');
            }
          }

          const insertSql = `
            INSERT INTO rca_five_whys (
              organization_id, investigation_id, step_number, why_question, answer, evidence_document_id
            ) VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (organization_id, investigation_id, step_number) DO UPDATE
            SET why_question = EXCLUDED.why_question, answer = EXCLUDED.answer, evidence_document_id = EXCLUDED.evidence_document_id
            RETURNING *;
          `;
          const res = await client.query(insertSql, [
            orgId,
            invId,
            body.stepNumber,
            body.whyQuestion,
            body.answer,
            body.evidenceDocumentId || null,
          ]);

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'rca_five_whys',
            entityId: res.rows[0].id,
            action: 'INSERT',
            actorId,
            correlationId,
            reasonForChange: `Recorded 5-Whys analysis step ${body.stepNumber}`,
            afterState: { stepNumber: body.stepNumber, whyQuestion: body.whyQuestion },
            ipAddress,
          });

          return res.rows[0];
        });

        return reply.status(201).send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, INVESTIGATION_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/investigations/:id/fishbone - Add Ishikawa 6M fishbone node
  fastify.post<{ Params: { id: string } }>(
    '/:id/fishbone',
    { preHandler: requirePermission('investigation:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const invId = req.params.id;
      if (!validateUuidOrReply(invId, 'investigationId', reply)) {
        return;
      }

      const body = parseZodOrReply(addFishboneSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const invRes = await client.query(
            'SELECT id FROM investigations WHERE organization_id = $1 AND id = $2;',
            [orgId, invId]
          );
          if (invRes.rows.length === 0) {
            throw new Error('INVESTIGATION_NOT_FOUND');
          }

          const insertSql = `
            INSERT INTO rca_fishbone_nodes (
              organization_id, investigation_id, category, factor, is_primary_cause, notes
            ) VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING *;
          `;
          const res = await client.query(insertSql, [
            orgId,
            invId,
            body.category,
            body.factor,
            body.isPrimaryCause || false,
            body.notes || null,
          ]);

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'rca_fishbone_nodes',
            entityId: res.rows[0].id,
            action: 'INSERT',
            actorId,
            correlationId,
            reasonForChange: `Added Ishikawa fishbone factor under ${body.category}`,
            afterState: { category: body.category, factor: body.factor, isPrimaryCause: body.isPrimaryCause || false },
            ipAddress,
          });

          return res.rows[0];
        });

        return reply.status(201).send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, INVESTIGATION_DOMAIN_ERRORS);
      }
    }
  );
}

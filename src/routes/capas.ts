import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { z } from 'zod';
import { requirePermission } from '../middleware/auth-rbac';
import {
  getRequestSourceIp,
  parsePaginationOrReply,
  parseZodOrReply,
  sendSafeDomainError,
  validateUuidOrReply,
} from '../middleware/route-helpers';
import { withTenantTransaction } from '../middleware/tenant-context';
import { CapaService, CreateCapaActionInput } from '../services/capa-service';
import { AuditService } from '../services/audit-service';

const CAPA_STATUSES = [
  'OPEN',
  'ACTION_PLANNING',
  'IMPLEMENTATION',
  'ACTION_PENDING',
  'VERIFICATION_PENDING',
  'EFFECTIVENESS_REVIEW',
  'CLOSED',
] as const;

const CAPA_RISK_LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;

const ACTION_TYPES = [
  'PROCESS_CHANGE',
  'DMR_REVISION',
  'RETRAINING',
  'SUPPLIER_SCAR',
  'DEVICE_RECALL',
  'DESIGN_CHANGE',
  'SOFTWARE_PATCH',
] as const;

const ACTION_STATUSES = [
  'PENDING',
  'IN_PROGRESS',
  'COMPLETED',
  'VERIFIED',
  'SUPERSEDED',
] as const;

const createCapaSchema = z
  .object({
    incidentId: z.string().uuid().optional(),
    investigationId: z.string().uuid().optional(),
    capaType: z.enum(['CORRECTIVE', 'PREVENTIVE']),
    title: z.string().trim().min(3).max(300),
    problemStatement: z.string().trim().min(5).max(10000),
    riskLevel: z.enum(CAPA_RISK_LEVELS),
    dueDate: z.string().trim().min(8).max(64),
  })
  .strict();

const listCapasQuerySchema = z
  .object({
    status: z.enum(CAPA_STATUSES).optional(),
    riskLevel: z.enum(CAPA_RISK_LEVELS).optional(),
    limit: z.string().optional(),
    offset: z.string().optional(),
  })
  .strict();

const addActionSchema = z
  .object({
    actionNumber: z.number().int().min(1).max(1000),
    actionType: z.enum(ACTION_TYPES),
    description: z.string().trim().min(5).max(4000),
    assigneeId: z.string().uuid(),
    dueDate: z.string().trim().min(8).max(64),
    dependsOnActionIds: z.array(z.string().uuid()).max(50).optional(),
  })
  .strict();

const updateActionSchema = z
  .object({
    status: z.enum(ACTION_STATUSES).optional(),
    completionNotes: z.string().trim().max(4000).optional(),
  })
  .strict();

const effectivenessReviewSchema = z
  .object({
    acceptanceCriteria: z.string().trim().min(5).max(4000),
    reviewPeriodDays: z.number().int().min(1).max(3650).optional(),
    scheduledDate: z.string().trim().min(8).max(64),
    isEffective: z.boolean().optional(),
    evidenceSummary: z.string().trim().max(4000).optional(),
    unsuccessfulActionPlan: z.string().trim().max(4000).optional(),
  })
  .strict();

const CAPA_DOMAIN_ERRORS = {
  CAPA_NOT_FOUND: {
    status: 404,
    code: 'CAPA_NOT_FOUND',
    message: 'CAPA record not found',
  },
  CAPA_ACTION_NOT_FOUND: {
    status: 404,
    code: 'CAPA_ACTION_NOT_FOUND',
    message: 'CAPA action record not found',
  },
  CAPA_ALREADY_CLOSED: {
    status: 409,
    code: 'CAPA_ALREADY_CLOSED',
    message: 'CAPA is already closed',
  },
  INCIDENT_NOT_FOUND: {
    status: 404,
    code: 'INCIDENT_NOT_FOUND',
    message: 'Referenced incident does not exist in organization',
  },
  INVESTIGATION_NOT_FOUND: {
    status: 404,
    code: 'INVESTIGATION_NOT_FOUND',
    message: 'Referenced investigation does not exist in organization',
  },
  ASSIGNEE_NOT_FOUND: {
    status: 400,
    code: 'INVALID_INPUT',
    message: 'Action assignee must be an active user in the organization',
  },
  ACTION_VERIFICATION_REQUIRES_COMPLETION: {
    status: 409,
    code: 'INVALID_ACTION_TRANSITION',
    message: 'Action must be COMPLETED before verification',
  },
  ACTION_VERIFICATION_SOD_VIOLATION: {
    status: 403,
    code: 'SOD_VIOLATION',
    message: 'Action assignee cannot verify their own CAPA action without capa:approve privilege',
  },
};

export async function capaRoutes(fastify: FastifyInstance): Promise<void> {
  // POST /api/v1/capas - Create new CAPA program
  fastify.post(
    '/',
    { preHandler: requirePermission('capa:write') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const ownerId = req.authContext!.actorId;
      const body = parseZodOrReply(createCapaSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          if (body.incidentId) {
            const incCheck = await client.query(
              'SELECT id FROM incidents WHERE organization_id = $1 AND id = $2;',
              [orgId, body.incidentId]
            );
            if (incCheck.rows.length === 0) throw new Error('INCIDENT_NOT_FOUND');
          }
          if (body.investigationId) {
            const invCheck = await client.query(
              'SELECT id FROM investigations WHERE organization_id = $1 AND id = $2;',
              [orgId, body.investigationId]
            );
            if (invCheck.rows.length === 0) throw new Error('INVESTIGATION_NOT_FOUND');
          }

          const countRes = await client.query(
            'SELECT count(*) FROM capas WHERE organization_id = $1;',
            [orgId]
          );
          const seq = parseInt(countRes.rows[0].count, 10) + 1;
          const year = new Date().getFullYear();
          const capaNumber = `CAPA-${year}-${seq.toString().padStart(4, '0')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

          const insertSql = `
            INSERT INTO capas (
              organization_id, capa_number, incident_id, investigation_id, capa_type,
              title, problem_statement, status, risk_level, owner_id, due_date
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'OPEN', $8, $9, $10)
            RETURNING id, capa_number, title, capa_type, status, risk_level, created_at;
          `;
          const capaRes = await client.query(insertSql, [
            orgId,
            capaNumber,
            body.incidentId || null,
            body.investigationId || null,
            body.capaType,
            body.title,
            body.problemStatement,
            body.riskLevel,
            ownerId,
            body.dueDate,
          ]);
          const capa = capaRes.rows[0];

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'capas',
            entityId: capa.id,
            action: 'INSERT',
            actorId: ownerId,
            correlationId,
            reasonForChange: 'Initiation of corrective and preventive action program',
            afterState: { capaNumber, status: 'OPEN', riskLevel: body.riskLevel },
            ipAddress,
          });

          return capa;
        });

        return reply.status(201).send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, CAPA_DOMAIN_ERRORS);
      }
    }
  );

  // GET /api/v1/capas - List CAPAs with filtering
  fastify.get(
    '/',
    { preHandler: requirePermission('capa:read') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const parsedQuery = parseZodOrReply(listCapasQuerySchema, req.query ?? {}, reply);
      if (!parsedQuery) {
        return;
      }
      const pagination = parsePaginationOrReply(req.query as Record<string, unknown>, reply, {
        defaultLimit: 50,
        maxLimit: 100,
      });
      if (!pagination) {
        return;
      }

      const { status, riskLevel } = parsedQuery;

      const res = await withTenantTransaction(orgId, async (client) => {
        let query = `
          SELECT c.id, c.capa_number, c.title, c.capa_type, c.status, c.risk_level,
                 c.due_date, c.created_at, c.closed_at,
                 u.full_name as owner_name, u.email as owner_email,
                 i.incident_number, i.title as incident_title
          FROM capas c
          JOIN users u ON c.organization_id = u.organization_id AND c.owner_id = u.id
          LEFT JOIN incidents i ON c.organization_id = i.organization_id AND c.incident_id = i.id
          WHERE c.organization_id = $1
        `;
        const params: unknown[] = [orgId];

        if (status) {
          params.push(status);
          query += ` AND c.status = $${params.length}`;
        }
        if (riskLevel) {
          params.push(riskLevel);
          query += ` AND c.risk_level = $${params.length}`;
        }

        query += ` ORDER BY c.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2};`;
        params.push(pagination.limit, pagination.offset);

        const queryRes = await client.query(query, params);
        return { items: queryRes.rows, total: queryRes.rowCount };
      });

      return reply.send(res);
    }
  );

  // GET /api/v1/capas/:id - Get full CAPA details
  fastify.get<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('capa:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const capaId = req.params.id;
      if (!validateUuidOrReply(capaId, 'capaId', reply)) {
        return;
      }

      const capaData = await withTenantTransaction(orgId, async (client) => {
        const capaRes = await client.query(
          `SELECT c.*, u.full_name as owner_name, u.email as owner_email,
                  i.incident_number, i.title as incident_title, i.severity as incident_severity
           FROM capas c
           JOIN users u ON c.organization_id = u.organization_id AND c.owner_id = u.id
           LEFT JOIN incidents i ON c.organization_id = i.organization_id AND c.incident_id = i.id
           WHERE c.organization_id = $1 AND c.id = $2;`,
          [orgId, capaId]
        );

        if (capaRes.rows.length === 0) {
          return null;
        }
        const capa = capaRes.rows[0];

        const actRes = await client.query(
          `SELECT a.*, u.full_name as assignee_name, ver.full_name as verified_by_name
           FROM capa_actions a
           JOIN users u ON a.organization_id = u.organization_id AND a.assignee_id = u.id
           LEFT JOIN users ver ON a.organization_id = ver.organization_id AND a.verified_by_id = ver.id
           WHERE a.organization_id = $1 AND a.capa_id = $2
           ORDER BY a.action_number ASC;`,
          [orgId, capaId]
        );

        const depRes = await client.query(
          `SELECT d.action_id, d.depends_on_action_id,
                  a1.action_number as action_number,
                  a2.action_number as depends_on_action_number
           FROM capa_action_dependencies d
           JOIN capa_actions a1 ON d.organization_id = a1.organization_id AND d.action_id = a1.id
           JOIN capa_actions a2 ON d.organization_id = a2.organization_id AND d.depends_on_action_id = a2.id
           WHERE d.organization_id = $1 AND a1.capa_id = $2;`,
          [orgId, capaId]
        );

        const effRes = await client.query(
          `SELECT er.*, u.full_name as evaluator_name
           FROM capa_effectiveness_reviews er
           LEFT JOIN users u ON er.organization_id = u.organization_id AND er.evaluator_id = u.id
           WHERE er.organization_id = $1 AND er.capa_id = $2
           ORDER BY er.scheduled_date DESC;`,
          [orgId, capaId]
        );

        return {
          ...capa,
          actions: actRes.rows,
          dependencies: depRes.rows,
          effectivenessReviews: effRes.rows,
        };
      });

      if (!capaData) {
        return reply.status(404).send({
          statusCode: 404,
          error: 'CAPA_NOT_FOUND',
          message: 'CAPA record not found',
        });
      }

      return reply.send(capaData);
    }
  );

  // POST /api/v1/capas/:id/actions - Add Action with DAG Dependency Validation
  fastify.post<{ Params: { id: string } }>(
    '/:id/actions',
    { preHandler: requirePermission('capa:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const capaId = req.params.id;
      if (!validateUuidOrReply(capaId, 'capaId', reply)) {
        return;
      }

      const body = parseZodOrReply(addActionSchema, req.body, reply);
      if (!body) {
        return;
      }
      const correlationId = req.correlationId;

      const actionInput: CreateCapaActionInput = {
        organizationId: orgId,
        capaId,
        actionNumber: body.actionNumber,
        actionType: body.actionType,
        description: body.description,
        assigneeId: body.assigneeId,
        dueDate: body.dueDate,
        dependsOnActionIds: body.dependsOnActionIds,
      };

      try {
        const actionId = await withTenantTransaction(orgId, async (client) => {
          const capaCheck = await client.query(
            'SELECT id, status FROM capas WHERE organization_id = $1 AND id = $2;',
            [orgId, capaId]
          );
          if (capaCheck.rows.length === 0) throw new Error('CAPA_NOT_FOUND');
          if (capaCheck.rows[0].status === 'CLOSED') throw new Error('CAPA_ALREADY_CLOSED');

          const assigneeCheck = await client.query(
            'SELECT id FROM users WHERE organization_id = $1 AND id = $2 AND is_active = TRUE;',
            [orgId, body.assigneeId]
          );
          if (assigneeCheck.rows.length === 0) throw new Error('ASSIGNEE_NOT_FOUND');

          return CapaService.addCapaAction(client, actionInput, actorId, correlationId);
        });

        return reply.status(201).send({ actionId, status: 'PENDING' });
      } catch (err) {
        const errMsg = (err as Error)?.message || '';
        if (errMsg.includes('CYCLE_DETECTED') || errMsg.includes('DAG')) {
          return reply.status(400).send({
            statusCode: 400,
            error: 'DAG_CYCLE_DETECTED',
            message: 'CAPA action dependency would introduce a cycle',
          });
        }
        return sendSafeDomainError(req, reply, err, CAPA_DOMAIN_ERRORS);
      }
    }
  );

  // PATCH /api/v1/capas/actions/:actionId - Update action status/completion with authentic verified_by_id
  fastify.patch<{ Params: { actionId: string } }>(
    '/actions/:actionId',
    { preHandler: requirePermission('capa:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const actionId = req.params.actionId;
      if (!validateUuidOrReply(actionId, 'actionId', reply)) {
        return;
      }

      const body = parseZodOrReply(updateActionSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const actRes = await client.query(
            'SELECT * FROM capa_actions WHERE organization_id = $1 AND id = $2 FOR UPDATE;',
            [orgId, actionId]
          );
          if (actRes.rows.length === 0) {
            throw new Error('CAPA_ACTION_NOT_FOUND');
          }
          const before = actRes.rows[0];

          const updates: string[] = [];
          const values: unknown[] = [orgId, actionId];

          if (body.status !== undefined) {
            if (body.status === 'VERIFIED') {
              if (before.status !== 'COMPLETED' && before.status !== 'VERIFIED') {
                throw new Error('ACTION_VERIFICATION_REQUIRES_COMPLETION');
              }
              if (
                before.assignee_id === actorId &&
                !req.authContext!.permissions.includes('capa:approve')
              ) {
                throw new Error('ACTION_VERIFICATION_SOD_VIOLATION');
              }
              values.push(body.status);
              updates.push(`status = $${values.length}`);
              updates.push('verified_at = CURRENT_TIMESTAMP');
              values.push(actorId);
              updates.push(`verified_by_id = $${values.length}`);
            } else {
              values.push(body.status);
              updates.push(`status = $${values.length}`);
              if (body.status === 'COMPLETED') {
                updates.push('completed_at = CURRENT_TIMESTAMP');
              }
            }
          }
          if (body.completionNotes !== undefined) {
            values.push(body.completionNotes);
            updates.push(`completion_notes = $${values.length}`);
          }

          if (updates.length === 0) {
            return before;
          }

          const updateSql = `
            UPDATE capa_actions
            SET ${updates.join(', ')}
            WHERE organization_id = $1 AND id = $2
            RETURNING *;
          `;
          const updateRes = await client.query(updateSql, values);
          const after = updateRes.rows[0];

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'capa_actions',
            entityId: actionId,
            action: 'UPDATE',
            actorId,
            correlationId,
            reasonForChange: `Updated action ${before.action_number} status to ${after.status}`,
            beforeState: { status: before.status, completionNotes: before.completion_notes },
            afterState: {
              status: after.status,
              completionNotes: after.completion_notes,
              verifiedById: after.verified_by_id || null,
            },
            ipAddress,
          });

          return after;
        });

        return reply.send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, CAPA_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/capas/:id/effectiveness-review - Conduct or schedule effectiveness review
  fastify.post<{ Params: { id: string } }>(
    '/:id/effectiveness-review',
    { preHandler: requirePermission('capa:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const evaluatorId = req.authContext!.actorId;
      const capaId = req.params.id;
      if (!validateUuidOrReply(capaId, 'capaId', reply)) {
        return;
      }

      const body = parseZodOrReply(effectivenessReviewSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const capaRes = await client.query(
            'SELECT id FROM capas WHERE organization_id = $1 AND id = $2;',
            [orgId, capaId]
          );
          if (capaRes.rows.length === 0) throw new Error('CAPA_NOT_FOUND');

          const isEvaluated = body.isEffective !== undefined;
          const insertSql = `
            INSERT INTO capa_effectiveness_reviews (
              organization_id, capa_id, review_period_days, acceptance_criteria, scheduled_date,
              evaluated_at, evaluator_id, is_effective, evidence_summary, unsuccessful_action_plan
            ) VALUES (
              $1, $2, $3, $4, $5,
              CASE WHEN $10::boolean THEN CURRENT_TIMESTAMP ELSE NULL END,
              $6, $7, $8, $9
            )
            RETURNING *;
          `;
          const effRes = await client.query(insertSql, [
            orgId,
            capaId,
            body.reviewPeriodDays || 90,
            body.acceptanceCriteria,
            body.scheduledDate,
            isEvaluated ? evaluatorId : null,
            isEvaluated ? body.isEffective : null,
            body.evidenceSummary || null,
            body.unsuccessfulActionPlan || null,
            isEvaluated,
          ]);
          const review = effRes.rows[0];

          await client.query(
            `UPDATE capas SET status = 'EFFECTIVENESS_REVIEW', updated_at = CURRENT_TIMESTAMP
             WHERE organization_id = $1 AND id = $2 AND status IN ('OPEN', 'ACTION_PLANNING', 'IMPLEMENTATION');`,
            [orgId, capaId]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'capa_effectiveness_reviews',
            entityId: review.id,
            action: 'INSERT',
            actorId: evaluatorId,
            correlationId,
            reasonForChange: `Recorded CAPA effectiveness review: is_effective=${body.isEffective}`,
            afterState: { capaId, isEffective: body.isEffective ?? null, scheduledDate: body.scheduledDate },
            ipAddress,
          });

          return review;
        });

        return reply.status(201).send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, CAPA_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/capas/:id/close - Close CAPA with full action, effectiveness, approval & SoD gating
  fastify.post<{ Params: { id: string } }>(
    '/:id/close',
    { preHandler: requirePermission('capa:close') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const capaId = req.params.id;
      if (!validateUuidOrReply(capaId, 'capaId', reply)) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        await withTenantTransaction(orgId, async (client) => {
          await CapaService.validateCapaClosure(client, orgId, capaId, {
            closerId: actorId,
            enforceSod: true,
          });

          await client.query(
            `UPDATE capas
             SET status = 'CLOSED', closed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
             WHERE organization_id = $1 AND id = $2;`,
            [orgId, capaId]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'capas',
            entityId: capaId,
            action: 'STATUS_CHANGE',
            actorId,
            correlationId,
            reasonForChange: 'All corrective actions verified, approval workflow approved, and effectiveness confirmed positive',
            afterState: { status: 'CLOSED' },
            ipAddress,
          });
        });

        return reply.send({ capaId, status: 'CLOSED', message: 'CAPA successfully closed' });
      } catch (err) {
        const msg = (err as Error)?.message || '';
        if (msg.startsWith('CAPA_CLOSURE_PREVENTED:')) {
          return reply.status(409).send({
            statusCode: 409,
            error: 'CAPA_CLOSURE_PREVENTED',
            message: msg.replace('CAPA_CLOSURE_PREVENTED: ', ''),
          });
        }
        return sendSafeDomainError(req, reply, err, CAPA_DOMAIN_ERRORS);
      }
    }
  );
}

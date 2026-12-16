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
import { AuditService } from '../services/audit-service';

const INCIDENT_SOURCES = [
  'INTERNAL_AUDIT',
  'CUSTOMER_COMPLAINT',
  'PRODUCTION_LINE',
  'SUPPLIER_NC',
  'SERVICE_REPORT',
  'CLINICAL_TRIAL',
] as const;

const INCIDENT_SEVERITIES = ['NEGLIGIBLE', 'MINOR', 'MAJOR', 'CRITICAL'] as const;

const PATIENT_IMPACT_LEVELS = [
  'NO_PATIENT_IMPACT',
  'MINOR_INJURY_TRANSIENT',
  'SERIOUS_INJURY_REVERSIBLE',
  'LIFE_THREATENING_PERMANENT',
  'DEATH',
] as const;

const INCIDENT_STATUSES = [
  'DRAFT',
  'SUBMITTED',
  'TRIAGED',
  'CONTAINMENT_ACTIVE',
  'INVESTIGATING',
  'RCA_REVIEW',
  'CAPA_EVALUATION',
  'CAPA_PENDING',
  'APPROVAL_PENDING',
  'CLOSED',
  'REOPENED',
  'CANCELLED',
] as const;

type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

const ALLOWED_INCIDENT_TRANSITIONS: Record<IncidentStatus, readonly IncidentStatus[]> = {
  DRAFT: ['SUBMITTED', 'CANCELLED'],
  SUBMITTED: ['TRIAGED', 'CONTAINMENT_ACTIVE', 'INVESTIGATING', 'CAPA_EVALUATION', 'CANCELLED'],
  TRIAGED: ['CONTAINMENT_ACTIVE', 'INVESTIGATING', 'CAPA_EVALUATION', 'CANCELLED'],
  CONTAINMENT_ACTIVE: ['INVESTIGATING', 'RCA_REVIEW', 'CAPA_EVALUATION', 'CANCELLED'],
  INVESTIGATING: ['RCA_REVIEW', 'CAPA_EVALUATION', 'CAPA_PENDING', 'CANCELLED'],
  RCA_REVIEW: ['CAPA_EVALUATION', 'CAPA_PENDING', 'APPROVAL_PENDING', 'INVESTIGATING'],
  CAPA_EVALUATION: ['CAPA_PENDING', 'APPROVAL_PENDING', 'CLOSED'],
  CAPA_PENDING: ['APPROVAL_PENDING', 'CLOSED'],
  APPROVAL_PENDING: ['CLOSED', 'REOPENED'],
  CLOSED: ['REOPENED'],
  REOPENED: ['INVESTIGATING', 'RCA_REVIEW', 'CAPA_EVALUATION', 'APPROVAL_PENDING', 'CLOSED'],
  CANCELLED: [],
};

const createIncidentSchema = z
  .object({
    title: z.string().trim().min(3).max(300),
    description: z.string().trim().min(5).max(10000),
    source: z.enum(INCIDENT_SOURCES),
    severity: z.enum(INCIDENT_SEVERITIES),
    occurrenceDate: z.string().trim().min(8).max(64).optional(),
    isMdrReportable: z.boolean().optional(),
    mdrRationale: z.string().trim().max(4000).optional(),
    patientImpactLevel: z.enum(PATIENT_IMPACT_LEVELS).optional(),
    rpnScore: z.number().int().min(1).max(1000).optional(),
    jiraIssueKey: z.string().trim().regex(/^[A-Z][A-Z0-9_]+-\d+$/).max(40).optional(),
    devices: z
      .array(
        z
          .object({
            deviceId: z.string().uuid(),
            lotId: z.string().uuid().optional(),
            unitId: z.string().uuid().optional(),
            quantityAffected: z.number().int().min(1).max(1000000).optional(),
          })
          .strict()
      )
      .max(50)
      .optional(),
  })
  .strict();

const updateIncidentSchema = z
  .object({
    title: z.string().trim().min(3).max(300).optional(),
    description: z.string().trim().min(5).max(10000).optional(),
    severity: z.enum(INCIDENT_SEVERITIES).optional(),
    rpnScore: z.number().int().min(1).max(1000).optional(),
    isMdrReportable: z.boolean().optional(),
    mdrRationale: z.string().trim().max(4000).optional(),
    patientImpactLevel: z.enum(PATIENT_IMPACT_LEVELS).optional(),
    reasonForChange: z.string().trim().min(3).max(1000).optional(),
  })
  .strict();

const assignIncidentSchema = z
  .object({
    assignedToUserId: z.string().uuid(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

const transitionIncidentSchema = z
  .object({
    toStatus: z.enum(INCIDENT_STATUSES),
    reasonForChange: z.string().trim().min(5).max(1000),
  })
  .strict();

const createInvestigationSchema = z
  .object({
    leadInvestigatorId: z.string().uuid().optional(),
    methodology: z.enum(['FIVE_WHYS', 'FISHBONE', 'HYBRID', 'FAULT_TREE']).optional(),
    summary: z.string().trim().min(5).max(5000).optional(),
    containmentActions: z.string().trim().max(5000).optional(),
  })
  .strict();

const listIncidentsQuerySchema = z
  .object({
    status: z.enum(INCIDENT_STATUSES).optional(),
    severity: z.enum(INCIDENT_SEVERITIES).optional(),
    limit: z.string().optional(),
    offset: z.string().optional(),
  })
  .strict();

const INCIDENT_DOMAIN_ERRORS = {
  INCIDENT_NOT_FOUND: {
    status: 404,
    code: 'INCIDENT_NOT_FOUND',
    message: 'Incident not found',
  },
  ASSIGNEE_NOT_FOUND: {
    status: 400,
    code: 'INVALID_INPUT',
    message: 'Assignee must be an active user in the organization',
  },
  DEVICE_NOT_FOUND: {
    status: 400,
    code: 'INVALID_INPUT',
    message: 'Referenced medical device or lot does not belong to the organization',
  },
  INVALID_STATUS_TRANSITION: {
    status: 409,
    code: 'INVALID_STATUS_TRANSITION',
    message: 'Requested incident lifecycle transition is not allowed from the current status',
  },
};

export async function incidentRoutes(fastify: FastifyInstance): Promise<void> {
  // POST /api/v1/incidents - Create new incident
  fastify.post(
    '/',
    { preHandler: requirePermission('incident:create') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const reporterId = req.authContext!.actorId;
      const body = parseZodOrReply(createIncidentSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const countRes = await client.query(
            'SELECT count(*) FROM incidents WHERE organization_id = $1;',
            [orgId]
          );
          const incSeq = parseInt(countRes.rows[0].count, 10) + 1;
          const year = new Date().getFullYear();
          const incNumber = `INC-${year}-${incSeq.toString().padStart(4, '0')}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;

          const insertSql = `
            INSERT INTO incidents (
              organization_id, incident_number, title, description, source, severity, status,
              reported_by_id, occurrence_date, is_mdr_reportable, mdr_reportability_rationale,
              patient_impact_level, rpn_score, jira_issue_key
            ) VALUES ($1, $2, $3, $4, $5, $6, 'SUBMITTED', $7, $8, $9, $10, $11, $12, $13)
            RETURNING id, incident_number, title, severity, status, created_at;
          `;
          const incRes = await client.query(insertSql, [
            orgId,
            incNumber,
            body.title,
            body.description,
            body.source,
            body.severity,
            reporterId,
            body.occurrenceDate || new Date().toISOString(),
            body.isMdrReportable || false,
            body.mdrRationale || null,
            body.patientImpactLevel || 'NO_PATIENT_IMPACT',
            body.rpnScore || null,
            body.jiraIssueKey || null,
          ]);
          const incident = incRes.rows[0];

          if (body.devices && body.devices.length > 0) {
            for (const dev of body.devices) {
              const devCheck = await client.query(
                'SELECT id FROM medical_devices WHERE organization_id = $1 AND id = $2;',
                [orgId, dev.deviceId]
              );
              if (devCheck.rows.length === 0) {
                throw new Error('DEVICE_NOT_FOUND');
              }

              await client.query(
                `INSERT INTO incident_devices (
                   organization_id, incident_id, device_id, lot_id, unit_id, quantity_affected
                 ) VALUES ($1, $2, $3, $4, $5, $6);`,
                [orgId, incident.id, dev.deviceId, dev.lotId || null, dev.unitId || null, dev.quantityAffected || 1]
              );
            }
          }

          await client.query(
            `INSERT INTO incident_status_history (
               organization_id, incident_id, from_status, to_status, changed_by_id, reason_for_change
             ) VALUES ($1, $2, 'DRAFT', 'SUBMITTED', $3, 'Initial Incident Intake Submission');`,
            [orgId, incident.id, reporterId]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'incidents',
            entityId: incident.id,
            action: 'INSERT',
            actorId: reporterId,
            correlationId,
            reasonForChange: 'Initial clinical non-conformance intake',
            afterState: { incidentNumber: incNumber, severity: body.severity, status: 'SUBMITTED' },
            ipAddress,
          });

          return incident;
        });

        return reply.status(201).send({
          incidentId: result.id,
          incidentNumber: result.incident_number,
          title: result.title,
          severity: result.severity,
          status: result.status,
          createdAt: result.created_at,
        });
      } catch (err) {
        return sendSafeDomainError(req, reply, err, INCIDENT_DOMAIN_ERRORS);
      }
    }
  );

  // GET /api/v1/incidents - List incidents with filtering
  fastify.get(
    '/',
    { preHandler: requirePermission('incident:read') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const parsedQuery = parseZodOrReply(listIncidentsQuerySchema, req.query ?? {}, reply);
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

      const { status, severity } = parsedQuery;

      const res = await withTenantTransaction(orgId, async (client) => {
        let query = `
          SELECT i.id, i.incident_number, i.title, i.severity, i.status, i.source,
                 i.occurrence_date, i.is_mdr_reportable, i.rpn_score, i.jira_issue_key,
                 i.created_at, u.full_name as reported_by_name,
                 assignee.full_name as assigned_to_name
          FROM incidents i
          LEFT JOIN users u ON i.organization_id = u.organization_id AND i.reported_by_id = u.id
          LEFT JOIN users assignee ON i.organization_id = assignee.organization_id AND i.assigned_to_id = assignee.id
          WHERE i.organization_id = $1
        `;
        const params: unknown[] = [orgId];

        if (status) {
          params.push(status);
          query += ` AND i.status = $${params.length}`;
        }
        if (severity) {
          params.push(severity);
          query += ` AND i.severity = $${params.length}`;
        }

        query += ` ORDER BY i.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2};`;
        params.push(pagination.limit, pagination.offset);

        const result = await client.query(query, params);
        return { items: result.rows, total: result.rowCount };
      });

      return reply.send(res);
    }
  );

  // GET /api/v1/incidents/:id - Get full incident details
  fastify.get<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('incident:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const incidentId = req.params.id;
      if (!validateUuidOrReply(incidentId, 'incidentId', reply)) {
        return;
      }

      const incidentData = await withTenantTransaction(orgId, async (client) => {
        const incRes = await client.query(
          `SELECT i.id, i.organization_id, i.incident_number, i.title, i.description, i.source,
                  i.severity, i.status, i.reported_by_id, i.assigned_to_id, i.occurrence_date,
                  i.is_mdr_reportable, i.mdr_reportability_rationale, i.patient_impact_level,
                  i.rpn_score, i.jira_issue_key, i.closed_at, i.created_at, i.updated_at,
                  u.full_name as reported_by_name, u.email as reported_by_email,
                  assignee.full_name as assigned_to_name, assignee.email as assigned_to_email
           FROM incidents i
           LEFT JOIN users u ON i.organization_id = u.organization_id AND i.reported_by_id = u.id
           LEFT JOIN users assignee ON i.organization_id = assignee.organization_id AND i.assigned_to_id = assignee.id
           WHERE i.organization_id = $1 AND i.id = $2;`,
          [orgId, incidentId]
        );

        if (incRes.rows.length === 0) {
          return null;
        }
        const incident = incRes.rows[0];

        const devRes = await client.query(
          `SELECT id.id, id.quantity_affected, md.id as device_id, md.model_number as device_model,
                  md.device_name, md.udi_di, md.fda_risk_class as classification,
                  dl.id as lot_id, dl.lot_batch_number as lot_number, dl.expiry_date as expiration_date,
                  du.id as unit_id, du.serial_number, du.current_status as current_quarantine_status
           FROM incident_devices id
           JOIN medical_devices md ON id.organization_id = md.organization_id AND id.device_id = md.id
           LEFT JOIN device_lots dl ON id.organization_id = dl.organization_id AND id.lot_id = dl.id
           LEFT JOIN device_units du ON id.organization_id = du.organization_id AND id.unit_id = du.id
           WHERE id.organization_id = $1 AND id.incident_id = $2;`,
          [orgId, incidentId]
        );

        const histRes = await client.query(
          `SELECT h.id, h.from_status, h.to_status, h.reason_for_change, h.created_at,
                  u.full_name as changed_by_name
           FROM incident_status_history h
           JOIN users u ON h.organization_id = u.organization_id AND h.changed_by_id = u.id
           WHERE h.organization_id = $1 AND h.incident_id = $2
           ORDER BY h.created_at ASC;`,
          [orgId, incidentId]
        );

        const quarRes = await client.query(
          `SELECT q.*, dl.lot_batch_number as lot_number, u.full_name as quarantined_by_name
           FROM quarantine_records q
           JOIN device_lots dl ON q.organization_id = dl.organization_id AND q.lot_id = dl.id
           JOIN users u ON q.organization_id = u.organization_id AND q.quarantined_by_id = u.id
           WHERE q.organization_id = $1 AND q.incident_id = $2;`,
          [orgId, incidentId]
        );

        const invRes = await client.query(
          `SELECT inv.*, u.full_name as lead_investigator_name
           FROM investigations inv
           JOIN users u ON inv.organization_id = u.organization_id AND inv.lead_investigator_id = u.id
           WHERE inv.organization_id = $1 AND inv.incident_id = $2;`,
          [orgId, incidentId]
        );

        return {
          ...incident,
          devices: devRes.rows,
          statusHistory: histRes.rows,
          quarantineRecords: quarRes.rows,
          investigations: invRes.rows,
        };
      });

      if (!incidentData) {
        return reply.status(404).send({
          statusCode: 404,
          error: 'INCIDENT_NOT_FOUND',
          message: 'Incident not found',
        });
      }

      return reply.send(incidentData);
    }
  );

  // PATCH /api/v1/incidents/:id - Update incident details
  fastify.patch<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('incident:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const incidentId = req.params.id;
      if (!validateUuidOrReply(incidentId, 'incidentId', reply)) {
        return;
      }

      const body = parseZodOrReply(updateIncidentSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const beforeRes = await client.query(
            `SELECT id, title, description, severity, rpn_score, is_mdr_reportable,
                    mdr_reportability_rationale, patient_impact_level, status
             FROM incidents
             WHERE organization_id = $1 AND id = $2
             FOR UPDATE;`,
            [orgId, incidentId]
          );
          if (beforeRes.rows.length === 0) {
            throw new Error('INCIDENT_NOT_FOUND');
          }
          const before = beforeRes.rows[0];

          const updates: string[] = [];
          const values: unknown[] = [orgId, incidentId];

          if (body.title !== undefined) {
            values.push(body.title);
            updates.push(`title = $${values.length}`);
          }
          if (body.description !== undefined) {
            values.push(body.description);
            updates.push(`description = $${values.length}`);
          }
          if (body.severity !== undefined) {
            values.push(body.severity);
            updates.push(`severity = $${values.length}`);
          }
          if (body.rpnScore !== undefined) {
            values.push(body.rpnScore);
            updates.push(`rpn_score = $${values.length}`);
          }
          if (body.isMdrReportable !== undefined) {
            values.push(body.isMdrReportable);
            updates.push(`is_mdr_reportable = $${values.length}`);
          }
          if (body.mdrRationale !== undefined) {
            values.push(body.mdrRationale);
            updates.push(`mdr_reportability_rationale = $${values.length}`);
          }
          if (body.patientImpactLevel !== undefined) {
            values.push(body.patientImpactLevel);
            updates.push(`patient_impact_level = $${values.length}`);
          }

          if (updates.length === 0) {
            return before;
          }

          updates.push('updated_at = CURRENT_TIMESTAMP');

          const updateSql = `
            UPDATE incidents
            SET ${updates.join(', ')}
            WHERE organization_id = $1 AND id = $2
            RETURNING id, organization_id, incident_number, title, description, severity,
                      rpn_score, is_mdr_reportable, mdr_reportability_rationale,
                      patient_impact_level, status, updated_at;
          `;
          const updateRes = await client.query(updateSql, values);
          const after = updateRes.rows[0];

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'incidents',
            entityId: incidentId,
            action: 'UPDATE',
            actorId,
            correlationId,
            reasonForChange: body.reasonForChange || 'Incident field updates',
            beforeState: { title: before.title, severity: before.severity, rpn: before.rpn_score },
            afterState: { title: after.title, severity: after.severity, rpn: after.rpn_score },
            ipAddress,
          });

          return after;
        });

        return reply.send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, INCIDENT_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/incidents/:id/assign - Assign investigator/owner
  fastify.post<{ Params: { id: string } }>(
    '/:id/assign',
    { preHandler: requirePermission('incident:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const incidentId = req.params.id;
      if (!validateUuidOrReply(incidentId, 'incidentId', reply)) {
        return;
      }

      const body = parseZodOrReply(assignIncidentSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const userRes = await client.query(
            'SELECT id, full_name, email FROM users WHERE organization_id = $1 AND id = $2 AND is_active = TRUE;',
            [orgId, body.assignedToUserId]
          );
          if (userRes.rows.length === 0) {
            throw new Error('ASSIGNEE_NOT_FOUND');
          }
          const assignee = userRes.rows[0];

          const updateRes = await client.query(
            `UPDATE incidents
             SET assigned_to_id = $3, updated_at = CURRENT_TIMESTAMP
             WHERE organization_id = $1 AND id = $2
             RETURNING id, incident_number, assigned_to_id;`,
            [orgId, incidentId, body.assignedToUserId]
          );
          if (updateRes.rows.length === 0) {
            throw new Error('INCIDENT_NOT_FOUND');
          }

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'incidents',
            entityId: incidentId,
            action: 'UPDATE',
            actorId,
            correlationId,
            reasonForChange: `Assigned incident to ${assignee.full_name}: ${body.notes || 'Quality investigation assignment'}`,
            afterState: { assignedToUserId: body.assignedToUserId, assigneeName: assignee.full_name },
            ipAddress,
          });

          return { ...updateRes.rows[0], assignee };
        });

        return reply.send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, INCIDENT_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/incidents/:id/transition - Formal status transition
  fastify.post<{ Params: { id: string } }>(
    '/:id/transition',
    { preHandler: requirePermission('incident:transition') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const incidentId = req.params.id;
      if (!validateUuidOrReply(incidentId, 'incidentId', reply)) {
        return;
      }

      const body = parseZodOrReply(transitionIncidentSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const incRes = await client.query<{ status: IncidentStatus; reported_by_id: string }>(
            'SELECT status, reported_by_id FROM incidents WHERE organization_id = $1 AND id = $2 FOR UPDATE;',
            [orgId, incidentId]
          );
          if (incRes.rows.length === 0) {
            throw new Error('INCIDENT_NOT_FOUND');
          }
          const fromStatus = incRes.rows[0].status;
          const allowedTargets = ALLOWED_INCIDENT_TRANSITIONS[fromStatus] || [];
          if (!allowedTargets.includes(body.toStatus)) {
            throw new Error('INVALID_STATUS_TRANSITION');
          }

          const updateRes = await client.query(
            `UPDATE incidents
             SET status = $3,
                 closed_at = CASE WHEN $3 = 'CLOSED' THEN CURRENT_TIMESTAMP ELSE closed_at END,
                 updated_at = CURRENT_TIMESTAMP
             WHERE organization_id = $1 AND id = $2
             RETURNING id, incident_number, status, closed_at;`,
            [orgId, incidentId, body.toStatus]
          );

          await client.query(
            `INSERT INTO incident_status_history (
               organization_id, incident_id, from_status, to_status, changed_by_id, reason_for_change
             ) VALUES ($1, $2, $3, $4, $5, $6);`,
            [orgId, incidentId, fromStatus, body.toStatus, actorId, body.reasonForChange]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'incidents',
            entityId: incidentId,
            action: 'STATUS_CHANGE',
            actorId,
            correlationId,
            reasonForChange: body.reasonForChange,
            beforeState: { status: fromStatus },
            afterState: { status: body.toStatus },
            ipAddress,
          });

          return updateRes.rows[0];
        });

        return reply.send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, INCIDENT_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/incidents/:id/investigations - Start investigation
  fastify.post<{ Params: { id: string } }>(
    '/:id/investigations',
    { preHandler: requirePermission('investigation:write') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const incidentId = req.params.id;
      if (!validateUuidOrReply(incidentId, 'incidentId', reply)) {
        return;
      }

      const body = parseZodOrReply(createInvestigationSchema, req.body ?? {}, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const incRes = await client.query(
            'SELECT id, incident_number FROM incidents WHERE organization_id = $1 AND id = $2;',
            [orgId, incidentId]
          );
          if (incRes.rows.length === 0) {
            throw new Error('INCIDENT_NOT_FOUND');
          }

          let leadId = actorId;
          if (body.leadInvestigatorId) {
            const leadRes = await client.query(
              'SELECT id FROM users WHERE organization_id = $1 AND id = $2 AND is_active = TRUE;',
              [orgId, body.leadInvestigatorId]
            );
            if (leadRes.rows.length === 0) {
              throw new Error('ASSIGNEE_NOT_FOUND');
            }
            leadId = leadRes.rows[0].id;
          }

          const insertSql = `
            INSERT INTO investigations (
              organization_id, incident_id, lead_investigator_id, methodology, summary, containment_actions, status
            ) VALUES ($1, $2, $3, $4, $5, $6, 'IN_PROGRESS')
            ON CONFLICT (organization_id, incident_id) DO UPDATE
            SET methodology = EXCLUDED.methodology, summary = EXCLUDED.summary, containment_actions = EXCLUDED.containment_actions
            RETURNING *;
          `;
          const invRes = await client.query(insertSql, [
            orgId,
            incidentId,
            leadId,
            body.methodology || 'HYBRID',
            body.summary || 'Formal Root Cause Analysis initiated.',
            body.containmentActions || null,
          ]);
          const investigation = invRes.rows[0];

          await client.query(
            `UPDATE incidents SET status = 'INVESTIGATING', updated_at = CURRENT_TIMESTAMP
             WHERE organization_id = $1 AND id = $2 AND status IN ('SUBMITTED', 'TRIAGED', 'CONTAINMENT_ACTIVE');`,
            [orgId, incidentId]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'investigations',
            entityId: investigation.id,
            action: 'INSERT',
            actorId,
            correlationId,
            reasonForChange: `Initiated root cause investigation (${body.methodology || 'HYBRID'})`,
            afterState: { incidentId, leadId, methodology: body.methodology || 'HYBRID', status: 'IN_PROGRESS' },
            ipAddress,
          });

          return investigation;
        });

        return reply.status(201).send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, INCIDENT_DOMAIN_ERRORS);
      }
    }
  );

  // GET /api/v1/incidents/:id/evidence - Get linked evidence documents
  fastify.get<{ Params: { id: string } }>(
    '/:id/evidence',
    { preHandler: requirePermission('incident:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const incidentId = req.params.id;
      if (!validateUuidOrReply(incidentId, 'incidentId', reply)) {
        return;
      }

      const res = await withTenantTransaction(orgId, async (client) => {
        const queryRes = await client.query(
          `SELECT d.id as document_id, d.document_code, d.title, d.classification,
                  dv.id as version_id, dv.version_number, dv.file_name, dv.storage_s3_uri,
                  dv.sha256_checksum, dv.mime_type, dv.file_size_bytes, dv.virus_scan_status,
                  dv.uploaded_by_id, dv.created_at as uploaded_at,
                  ea.id as attachment_id, ea.entity_type
           FROM entity_attachments ea
           JOIN documents d ON ea.organization_id = d.organization_id AND ea.document_id = d.id
           JOIN document_versions dv ON d.organization_id = dv.organization_id AND d.current_version_id = dv.id
           WHERE ea.organization_id = $1 AND ea.entity_id = $2 AND ea.entity_type = 'INCIDENT'
           ORDER BY dv.created_at DESC;`,
          [orgId, incidentId]
        );
        return { items: queryRes.rows };
      });

      return reply.send(res);
    }
  );
}

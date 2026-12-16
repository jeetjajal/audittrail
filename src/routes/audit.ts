import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { requirePermission } from '../middleware/auth-rbac';
import { parsePaginationOrReply, validateUuidOrReply } from '../middleware/route-helpers';
import { withTenantTransaction } from '../middleware/tenant-context';
import { AuditService } from '../services/audit-service';

const ENTITY_NAME_REGEX = /^[a-z0-9_]{1,64}$/;

export async function auditRoutes(fastify: FastifyInstance): Promise<void> {
  // GET /api/v1/audit/verify - Verify cryptographic ledger integrity
  fastify.get<{ Querystring: { fromSeq?: string; toSeq?: string } }>(
    '/verify',
    { preHandler: requirePermission('audit:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const rawFrom = req.query.fromSeq !== undefined ? String(req.query.fromSeq).trim() : '1';
      const rawTo = req.query.toSeq !== undefined ? String(req.query.toSeq).trim() : '1000';

      if (!/^\d+$/.test(rawFrom) || !/^\d+$/.test(rawTo)) {
        return reply.status(400).send({
          statusCode: 400,
          error: 'INVALID_INPUT',
          message: 'fromSeq and toSeq must be positive integers',
        });
      }

      const fromSeq = Number(rawFrom);
      const toSeq = Number(rawTo);
      if (
        !Number.isSafeInteger(fromSeq) ||
        !Number.isSafeInteger(toSeq) ||
        fromSeq < 1 ||
        toSeq < fromSeq ||
        toSeq - fromSeq > 5000
      ) {
        return reply.status(400).send({
          statusCode: 400,
          error: 'INVALID_INPUT',
          message: 'Sequence verification range must be positive with span <= 5000 events',
        });
      }

      const result = await withTenantTransaction(orgId, async (client) => {
        return AuditService.verifyTenantChain(client, orgId, fromSeq, toSeq);
      });
      reply.send(result);
    }
  );

  // GET /api/v1/audit/events - Query audit log with pagination
  fastify.get<{ Querystring: { limit?: string; offset?: string; entityName?: string } }>(
    '/events',
    { preHandler: requirePermission('audit:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const pagination = parsePaginationOrReply(req.query, reply, { defaultLimit: 50, maxLimit: 100 });
      if (!pagination) {
        return;
      }

      const rawEntity = req.query.entityName !== undefined ? String(req.query.entityName).trim() : undefined;
      if (rawEntity !== undefined && rawEntity !== '' && !ENTITY_NAME_REGEX.test(rawEntity)) {
        return reply.status(400).send({
          statusCode: 400,
          error: 'INVALID_INPUT',
          message: 'entityName must be a valid snake_case identifier',
        });
      }
      const entityName = rawEntity && rawEntity.length > 0 ? rawEntity : undefined;

      const res = await withTenantTransaction(orgId, async (client) => {
        let query = `
          SELECT a.id, a.sequence_number, a.entity_name, a.entity_id, a.action,
                 a.actor_id, a.correlation_id, a.reason_for_change, a.before_state, a.after_state,
                 a.previous_event_hash, a.event_hash, a.created_at,
                 u.full_name as actor_name, u.email as actor_email
          FROM audit_events a
          LEFT JOIN users u ON a.organization_id = u.organization_id AND a.actor_id = u.id
          WHERE a.organization_id = $1
        `;
        const params: unknown[] = [orgId];

        if (entityName) {
          params.push(entityName);
          query += ` AND a.entity_name = $${params.length}`;
        }

        query += ` ORDER BY a.sequence_number DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2};`;
        params.push(pagination.limit, pagination.offset);

        const queryRes = await client.query(query, params);
        return { events: queryRes.rows, total: queryRes.rowCount };
      });

      reply.send(res);
    }
  );

  // GET /api/v1/audit/events/:id - Get single audit event by ID
  fastify.get<{ Params: { id: string } }>(
    '/events/:id',
    { preHandler: requirePermission('audit:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const eventId = req.params.id;
      if (!validateUuidOrReply(eventId, 'eventId', reply)) {
        return;
      }

      const event = await withTenantTransaction(orgId, async (client) => {
        const res = await client.query(
          `SELECT a.id, a.organization_id, a.sequence_number, a.entity_name, a.entity_id, a.action,
                  a.actor_id, a.correlation_id, a.reason_for_change, a.before_state, a.after_state,
                  a.previous_event_hash, a.event_hash, a.created_at,
                  u.full_name as actor_name, u.email as actor_email
           FROM audit_events a
           LEFT JOIN users u ON a.organization_id = u.organization_id AND a.actor_id = u.id
           WHERE a.organization_id = $1 AND a.id = $2;`,
          [orgId, eventId]
        );

        if (res.rows.length === 0) {
          return null;
        }
        return res.rows[0];
      });

      if (!event) {
        return reply.status(404).send({
          statusCode: 404,
          error: 'AUDIT_EVENT_NOT_FOUND',
          message: 'Audit event record not found',
        });
      }

      reply.send(event);
    }
  );
}

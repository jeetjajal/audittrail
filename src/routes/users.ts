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

const updateUserStatusSchema = z
  .object({
    isActive: z.boolean(),
    reasonForChange: z.string().trim().min(5).max(1000),
  })
  .strict();

const USER_DOMAIN_ERRORS = {
  USER_NOT_FOUND: {
    status: 404,
    code: 'USER_NOT_FOUND',
    message: 'User not found in organization',
  },
  SELF_DEACTIVATION_FORBIDDEN: {
    status: 400,
    code: 'SELF_DEACTIVATION_FORBIDDEN',
    message: 'Administrators cannot deactivate their own active account',
  },
};

export async function userRoutes(fastify: FastifyInstance): Promise<void> {
  // GET /api/v1/users - List authorized clinical users with their roles
  fastify.get(
    '/',
    { preHandler: requirePermission('user:read') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;

      const users = await withTenantTransaction(orgId, async (client) => {
        const queryRes = await client.query(
          `SELECT u.id, u.atlassian_account_id, u.email, u.full_name, u.job_title,
                  u.department, u.is_active, u.created_at,
                  COALESCE(
                    json_agg(
                      json_build_object('id', r.id, 'code', r.code, 'name', r.name)
                    ) FILTER (WHERE r.id IS NOT NULL), '[]'::json
                  ) as roles
           FROM users u
           LEFT JOIN user_roles ur ON u.organization_id = ur.organization_id AND u.id = ur.user_id
           LEFT JOIN roles r ON ur.organization_id = r.organization_id AND ur.role_id = r.id
           WHERE u.organization_id = $1
           GROUP BY u.id
           ORDER BY u.full_name ASC;`,
          [orgId]
        );
        return queryRes.rows;
      });

      return reply.status(200).send({ items: users, total: users.length });
    }
  );

  // GET /api/v1/users/:id - Fetch user details & granted permissions
  fastify.get<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('user:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const userId = req.params.id;
      if (!validateUuidOrReply(userId, 'userId', reply)) {
        return;
      }

      try {
        const user = await withTenantTransaction(orgId, async (client) => {
          const userRes = await client.query(
            `SELECT u.id, u.atlassian_account_id, u.email, u.full_name, u.job_title,
                    u.department, u.is_active, u.created_at
             FROM users u
             WHERE u.organization_id = $1 AND u.id = $2;`,
            [orgId, userId]
          );

          if (userRes.rows.length === 0) {
            throw new Error('USER_NOT_FOUND');
          }

          const permRes = await client.query(
            `SELECT DISTINCT p.code, p.module, p.description
             FROM user_roles ur
             JOIN role_permissions rp ON ur.organization_id = rp.organization_id AND ur.role_id = rp.role_id
             JOIN permissions p ON rp.permission_id = p.id
             WHERE ur.organization_id = $1
               AND ur.user_id = $2
               AND p.code NOT LIKE 'PLATFORM\\_%' ESCAPE '\\'
               AND p.code NOT LIKE 'SUPER\\_%' ESCAPE '\\';`,
            [orgId, userId]
          );

          return {
            ...userRes.rows[0],
            permissions: permRes.rows.map((p) => p.code),
          };
        });

        return reply.status(200).send(user);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, USER_DOMAIN_ERRORS);
      }
    }
  );

  // PATCH /api/v1/users/:id/status - Activate or deactivate user (with 21 CFR Part 11 audit)
  fastify.patch<{ Params: { id: string } }>(
    '/:id/status',
    { preHandler: requirePermission('user:manage') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const targetUserId = req.params.id;
      if (!validateUuidOrReply(targetUserId, 'userId', reply)) {
        return;
      }

      const body = parseZodOrReply(updateUserStatusSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          if (targetUserId === actorId && body.isActive === false) {
            throw new Error('SELF_DEACTIVATION_FORBIDDEN');
          }

          const beforeRes = await client.query(
            'SELECT id, full_name, email, is_active FROM users WHERE organization_id = $1 AND id = $2 FOR UPDATE;',
            [orgId, targetUserId]
          );
          if (beforeRes.rows.length === 0) throw new Error('USER_NOT_FOUND');
          const before = beforeRes.rows[0];

          await client.query(
            'UPDATE users SET is_active = $3, updated_at = CURRENT_TIMESTAMP WHERE organization_id = $1 AND id = $2;',
            [orgId, targetUserId, body.isActive]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'users',
            entityId: targetUserId,
            action: 'STATUS_CHANGE',
            actorId,
            correlationId,
            reasonForChange: `Changed user active status to ${body.isActive}: ${body.reasonForChange}`,
            beforeState: { isActive: before.is_active },
            afterState: { isActive: body.isActive },
            ipAddress,
          });

          return {
            userId: targetUserId,
            fullName: before.full_name,
            isActive: body.isActive,
            updatedAt: new Date().toISOString(),
          };
        });

        return reply.status(200).send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, USER_DOMAIN_ERRORS);
      }
    }
  );

  // GET /api/v1/users/roles - List defined roles in organization
  fastify.get(
    '/roles',
    { preHandler: requirePermission('user:read') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;

      const roles = await withTenantTransaction(orgId, async (client) => {
        const queryRes = await client.query(
          `SELECT r.id, r.code, r.name, r.description, r.is_system,
                  count(ur.user_id) as assigned_users_count
           FROM roles r
           LEFT JOIN user_roles ur ON r.organization_id = ur.organization_id AND r.id = ur.role_id
           WHERE r.organization_id = $1
           GROUP BY r.id
           ORDER BY r.name ASC;`,
          [orgId]
        );
        return queryRes.rows;
      });

      return reply.status(200).send({ items: roles, total: roles.length });
    }
  );

  // GET /api/v1/users/permissions - List tenant-scoped regulatory permissions
  fastify.get(
    '/permissions',
    { preHandler: requirePermission('user:read') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const permissions = await withTenantTransaction(orgId, async (client) => {
        const queryRes = await client.query(
          `SELECT id, code, module, description
           FROM permissions
           WHERE code NOT LIKE 'PLATFORM\\_%' ESCAPE '\\'
             AND code NOT LIKE 'SUPER\\_%' ESCAPE '\\'
           ORDER BY module ASC, code ASC;`
        );
        return queryRes.rows;
      });

      return reply.status(200).send({ items: permissions, total: permissions.length });
    }
  );
}

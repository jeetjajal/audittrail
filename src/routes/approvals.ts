import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createRemoteJWKSet } from 'jose';
import { config } from '../config';
import { requirePermission } from '../middleware/auth-rbac';
import { FitJwksKeyResolver } from '../middleware/fit-verifier';
import {
  getRequestSourceIp,
  getRequestUserAgent,
  parseZodOrReply,
  sendSafeDomainError,
  validateUuidOrReply,
} from '../middleware/route-helpers';
import { withTenantTransaction } from '../middleware/tenant-context';
import { AuditService } from '../services/audit-service';
import { SIGNATURE_DOMAIN_ERRORS, SignatureService } from '../services/signature-service';

const APPROVAL_JWKS = createRemoteJWKSet(new URL(config.forgeJwksUrl), {
  cooldownDuration: 30000,
  cacheMaxAge: 600000,
});

const createWorkflowSchema = z
  .object({
    entityType: z.enum(['INCIDENT', 'INVESTIGATION', 'CAPA']),
    entityId: z.string().uuid(),
    workflowType: z.enum([
      'CAPA_CLOSURE',
      'INVESTIGATION_SIGN_OFF',
      'NC_DISPOSITION',
      'EFFECTIVENESS_APPROVAL',
    ]),
    steps: z
      .array(
        z
          .object({
            stepOrder: z.number().int().min(1).max(20),
            stepName: z.string().trim().min(2).max(150),
            requiredRoleId: z.string().uuid(),
          })
          .strict()
      )
      .min(1)
      .max(10),
  })
  .strict();

const approveStepSchema = z
  .object({
    meaningOfSignature: z.enum(['AUTHORED', 'REVIEWED', 'APPROVED', 'VERIFIED']),
    reauthMechanism: z
      .enum(['PASSWORD_STEP_UP', 'MFA_TOTP', 'FIDO2_PASSKEY', 'ATLASSIAN_REAUTH_JWT'])
      .default('PASSWORD_STEP_UP'),
    challengeId: z.string().uuid().optional(),
    challengeToken: z.string().trim().min(16).max(512).optional(),
    password: z.string().min(1).max(1024).optional(),
    reauthProofToken: z.string().trim().min(16).max(4096).optional(),
    notes: z.string().trim().max(1000).optional(),
  })
  .strict();

const rejectStepSchema = z
  .object({
    rejectionReason: z.string().trim().min(5).max(1000),
  })
  .strict();

const APPROVAL_DOMAIN_ERRORS = {
  ...SIGNATURE_DOMAIN_ERRORS,
  WORKFLOW_NOT_FOUND: {
    status: 404,
    code: 'WORKFLOW_NOT_FOUND',
    message: 'Approval workflow not found',
  },
  ROLE_NOT_FOUND: {
    status: 400,
    code: 'INVALID_INPUT',
    message: 'One or more requiredRoleId values do not exist in organization',
  },
  INVALID_STEP_ORDER: {
    status: 400,
    code: 'INVALID_INPUT',
    message: 'Workflow steps must have sequential unique stepOrder values starting from 1',
  },
};

export interface ApprovalRoutesOptions {
  fitJwksResolver?: FitJwksKeyResolver;
}

export async function approvalRoutes(
  fastify: FastifyInstance,
  options: ApprovalRoutesOptions = {}
): Promise<void> {
  const jwksResolver = options.fitJwksResolver ?? APPROVAL_JWKS;

  // POST /api/v1/approvals - Create multi-stage approval workflow
  fastify.post(
    '/',
    { preHandler: requirePermission('approval:manage') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const body = parseZodOrReply(createWorkflowSchema, req.body, reply);
      if (!body) {
        return;
      }

      const sortedSteps = [...body.steps].sort((a, b) => a.stepOrder - b.stepOrder);
      const validOrders = sortedSteps.every((step, idx) => step.stepOrder === idx + 1);
      if (!validOrders) {
        return reply.status(400).send({
          statusCode: 400,
          error: 'INVALID_INPUT',
          message: 'Workflow steps must have sequential unique stepOrder values starting from 1',
        });
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          // Verify target entity actually exists in tenant
          const entityTable =
            body.entityType === 'CAPA'
              ? 'capas'
              : body.entityType === 'INCIDENT'
              ? 'incidents'
              : 'investigations';
          const targetRes = await client.query(
            `SELECT id FROM ${entityTable} WHERE organization_id = $1 AND id = $2;`,
            [orgId, body.entityId]
          );
          if (targetRes.rows.length === 0) {
            throw new Error('TARGET_ENTITY_NOT_FOUND');
          }

          // Validate every requiredRoleId belongs to this organization
          for (const step of sortedSteps) {
            const roleCheck = await client.query(
              'SELECT id FROM roles WHERE organization_id = $1 AND id = $2;',
              [orgId, step.requiredRoleId]
            );
            if (roleCheck.rows.length === 0) {
              throw new Error('ROLE_NOT_FOUND');
            }
          }

          const wfSql = `
            INSERT INTO approval_workflows (
              organization_id, entity_type, entity_id, workflow_type, current_step, status
            ) VALUES ($1, $2, $3, $4, 1, 'IN_PROGRESS')
            RETURNING id, organization_id, entity_type, entity_id, workflow_type, current_step, status, created_at;
          `;
          const wfRes = await client.query(wfSql, [
            orgId,
            body.entityType,
            body.entityId,
            body.workflowType,
          ]);
          const workflow = wfRes.rows[0];

          const createdSteps = [];
          for (const step of sortedSteps) {
            const stepSql = `
              INSERT INTO approval_steps (
                organization_id, workflow_id, step_order, step_name, required_role_id, status
              ) VALUES ($1, $2, $3, $4, $5, 'PENDING')
              RETURNING id, organization_id, workflow_id, step_order, step_name, required_role_id, status;
            `;
            const stepRes = await client.query(stepSql, [
              orgId,
              workflow.id,
              step.stepOrder,
              step.stepName,
              step.requiredRoleId,
            ]);
            createdSteps.push(stepRes.rows[0]);
          }

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'approval_workflows',
            entityId: workflow.id,
            action: 'INSERT',
            actorId,
            correlationId,
            reasonForChange: `Initiated approval workflow for ${body.entityType} (${body.workflowType})`,
            afterState: { workflowId: workflow.id, totalSteps: createdSteps.length },
            ipAddress,
          });

          return { ...workflow, steps: createdSteps };
        });

        return reply.status(201).send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, APPROVAL_DOMAIN_ERRORS);
      }
    }
  );

  // GET /api/v1/approvals/pending - List pending approval steps across tenant
  fastify.get(
    '/pending',
    { preHandler: requirePermission('approval:read') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;

      const res = await withTenantTransaction(orgId, async (client) => {
        const queryRes = await client.query(
          `SELECT s.id as step_id, s.step_order, s.step_name, s.status as step_status,
                  w.id as workflow_id, w.entity_type, w.entity_id, w.workflow_type,
                  w.created_at as workflow_created_at,
                  r.name as required_role_name
           FROM approval_steps s
           JOIN approval_workflows w ON s.organization_id = w.organization_id AND s.workflow_id = w.id
           JOIN roles r ON s.organization_id = r.organization_id AND s.required_role_id = r.id
           WHERE s.organization_id = $1 AND s.status = 'PENDING' AND w.status = 'IN_PROGRESS'
           ORDER BY s.step_order ASC, w.created_at ASC;`,
          [orgId]
        );
        return { items: queryRes.rows, total: queryRes.rowCount };
      });

      return reply.send(res);
    }
  );

  // POST /api/v1/approvals/:id/approve - Execute 21 CFR Part 11 e-signature approval via SignatureService
  fastify.post<{ Params: { id: string } }>(
    '/:id/approve',
    { preHandler: requirePermission('signature:execute') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const stepId = req.params.id;
      if (!validateUuidOrReply(stepId, 'stepId', reply)) {
        return;
      }

      const body = parseZodOrReply(approveStepSchema, req.body, reply);
      if (!body) {
        return;
      }

      try {
        const result = await SignatureService.executeApprovalSignature({
          organizationId: orgId,
          authContext: req.authContext!,
          approvalStepId: stepId,
          meaningOfSignature: body.meaningOfSignature,
          reauthMechanism: body.reauthMechanism,
          challengeId: body.challengeId,
          challengeToken: body.challengeToken,
          password: body.password,
          reauthProofToken: body.reauthProofToken,
          ipAddress: getRequestSourceIp(req),
          userAgent: getRequestUserAgent(req),
          correlationId: req.correlationId,
          notes: body.notes,
          fitJwksResolver: jwksResolver,
          logger: req.log,
        });

        return reply.status(200).send({
          signatureId: result.signatureId,
          signerName: result.signerName,
          meaning: result.meaning,
          signedAt: result.signedAt,
          manifestHash: result.signatureManifestHash,
          recordDigestSha256: result.recordDigestSha256,
          reauthChallengeId: result.reauthChallengeId,
          stepStatus: result.stepStatus,
          workflowStatus: result.workflowStatus,
        });
      } catch (err) {
        return sendSafeDomainError(req, reply, err, APPROVAL_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/approvals/:id/reject - Reject approval step with authorization, SoD & real actorId
  fastify.post<{ Params: { id: string } }>(
    '/:id/reject',
    { preHandler: requirePermission('approval:reject') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const actorId = req.authContext!.actorId;
      const stepId = req.params.id;
      if (!validateUuidOrReply(stepId, 'stepId', reply)) {
        return;
      }

      const body = parseZodOrReply(rejectStepSchema, req.body, reply);
      if (!body) {
        return;
      }

      const correlationId = req.correlationId;
      const ipAddress = getRequestSourceIp(req);

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const stepRes = await client.query(
            `SELECT s.id, s.workflow_id, s.step_order, s.step_name, s.status AS step_status,
                    s.required_role_id, w.current_step, w.status AS workflow_status
             FROM approval_steps s
             JOIN approval_workflows w
               ON s.organization_id = w.organization_id AND s.workflow_id = w.id
             WHERE s.organization_id = $1 AND s.id = $2
             FOR UPDATE OF s, w;`,
            [orgId, stepId]
          );
          if (stepRes.rows.length === 0) throw new Error('APPROVAL_STEP_NOT_FOUND');
          const step = stepRes.rows[0];

          if (step.workflow_status !== 'IN_PROGRESS') throw new Error('WORKFLOW_NOT_IN_PROGRESS');
          if (step.step_status !== 'PENDING') throw new Error('APPROVAL_STEP_NOT_PENDING');
          if (Number(step.step_order) !== Number(step.current_step)) {
            throw new Error('APPROVAL_STEP_OUT_OF_SEQUENCE');
          }

          const roleCheck = await client.query(
            `SELECT 1 FROM user_roles
             WHERE organization_id = $1 AND user_id = $2 AND role_id = $3 LIMIT 1;`,
            [orgId, actorId, step.required_role_id]
          );
          if (roleCheck.rows.length === 0) {
            throw new Error('SIGNER_NOT_AUTHORIZED_FOR_STEP_ROLE');
          }

          await client.query(
            "UPDATE approval_steps SET status = 'REJECTED' WHERE organization_id = $1 AND id = $2;",
            [orgId, stepId]
          );
          await client.query(
            "UPDATE approval_workflows SET status = 'REJECTED' WHERE organization_id = $1 AND id = $2;",
            [orgId, step.workflow_id]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: orgId,
            entityName: 'approval_steps',
            entityId: stepId,
            action: 'REJECT',
            actorId,
            correlationId,
            reasonForChange: `Rejected step "${step.step_name}": ${body.rejectionReason}`,
            afterState: {
              stepStatus: 'REJECTED',
              workflowStatus: 'REJECTED',
              rejectionReason: body.rejectionReason,
            },
            ipAddress,
          });

          return { stepId, status: 'REJECTED', rejectionReason: body.rejectionReason };
        });

        return reply.send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, APPROVAL_DOMAIN_ERRORS);
      }
    }
  );

  // GET /api/v1/approvals/:id - Get workflow details and step progression
  fastify.get<{ Params: { id: string } }>(
    '/:id',
    { preHandler: requirePermission('approval:read') },
    async (req, reply) => {
      const orgId = req.tenantOrganizationId!;
      const workflowId = req.params.id;
      if (!validateUuidOrReply(workflowId, 'workflowId', reply)) {
        return;
      }

      try {
        const result = await withTenantTransaction(orgId, async (client) => {
          const wfRes = await client.query(
            `SELECT id, entity_type, entity_id, workflow_type, current_step, status, created_at
             FROM approval_workflows
             WHERE organization_id = $1 AND id = $2;`,
            [orgId, workflowId]
          );
          if (wfRes.rows.length === 0) throw new Error('WORKFLOW_NOT_FOUND');
          const workflow = wfRes.rows[0];

          const stepsRes = await client.query(
            `SELECT s.id, s.step_order, s.step_name, s.status, s.required_role_id,
                    r.name as required_role_name,
                    sig.id as signature_id, sig.signer_name_snapshot, sig.meaning_of_signature,
                    sig.signed_at, sig.signature_manifest_hash
             FROM approval_steps s
             JOIN roles r ON s.organization_id = r.organization_id AND s.required_role_id = r.id
             LEFT JOIN electronic_signatures sig ON s.organization_id = sig.organization_id AND s.id = sig.approval_step_id
             WHERE s.organization_id = $1 AND s.workflow_id = $2
             ORDER BY s.step_order ASC;`,
            [orgId, workflowId]
          );

          return {
            ...workflow,
            steps: stepsRes.rows,
          };
        });

        return reply.send(result);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, APPROVAL_DOMAIN_ERRORS);
      }
    }
  );
}

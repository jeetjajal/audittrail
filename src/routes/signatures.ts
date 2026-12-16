import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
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
} from '../middleware/route-helpers';
import {
  SIGNATURE_DOMAIN_ERRORS,
  SignatureService,
} from '../services/signature-service';

const CHALLENGE_JWKS = createRemoteJWKSet(new URL(config.forgeJwksUrl), {
  cooldownDuration: 30000,
  cacheMaxAge: 600000,
});

const createChallengeSchema = z
  .object({
    approvalStepId: z.string().uuid(),
    meaningOfSignature: z.enum(['AUTHORED', 'REVIEWED', 'APPROVED', 'VERIFIED']),
    reauthMechanism: z
      .enum(['PASSWORD_STEP_UP', 'MFA_TOTP', 'FIDO2_PASSKEY', 'ATLASSIAN_REAUTH_JWT'])
      .default('PASSWORD_STEP_UP'),
  })
  .strict();

const executeSignatureSchema = z
  .object({
    approvalStepId: z.string().uuid(),
    meaningOfSignature: z.enum(['AUTHORED', 'REVIEWED', 'APPROVED', 'VERIFIED']),
    reauthMechanism: z.enum([
      'PASSWORD_STEP_UP',
      'MFA_TOTP',
      'FIDO2_PASSKEY',
      'ATLASSIAN_REAUTH_JWT',
    ]),
    challengeId: z.string().uuid(),
    challengeToken: z.string().trim().min(16).max(512),
    password: z.string().min(1).max(1024).optional(),
    reauthProofToken: z.string().trim().min(16).max(4096).optional(),
  })
  .strict();

export interface SignatureRoutesOptions {
  fitJwksResolver?: FitJwksKeyResolver;
}

export async function signatureRoutes(
  fastify: FastifyInstance,
  options: SignatureRoutesOptions = {}
): Promise<void> {
  const jwksResolver = options.fitJwksResolver ?? CHALLENGE_JWKS;

  // POST /api/v1/signatures/challenges - Issue bound step-up signature challenge
  fastify.post(
    '/challenges',
    { preHandler: requirePermission('signature:execute') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const authContext = req.authContext!;
      const body = parseZodOrReply(createChallengeSchema, req.body, reply);
      if (!body) {
        return;
      }

      try {
        const challenge = await SignatureService.createStepUpChallenge({
          organizationId: orgId,
          authContext,
          approvalStepId: body.approvalStepId,
          meaningOfSignature: body.meaningOfSignature,
          reauthMechanism: body.reauthMechanism,
          ipAddress: getRequestSourceIp(req),
          correlationId: req.correlationId,
        });

        return reply.status(201).send(challenge);
      } catch (err) {
        return sendSafeDomainError(req, reply, err, SIGNATURE_DOMAIN_ERRORS);
      }
    }
  );

  // POST /api/v1/signatures/execute - Consume step-up challenge & persist Part 11 e-signature
  fastify.post(
    '/execute',
    { preHandler: requirePermission('signature:execute') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = req.tenantOrganizationId!;
      const authContext = req.authContext!;
      const body = parseZodOrReply(executeSignatureSchema, req.body, reply);
      if (!body) {
        return;
      }

      try {
        const signatureResult = await SignatureService.executeApprovalSignature({
          organizationId: orgId,
          authContext,
          approvalStepId: body.approvalStepId,
          meaningOfSignature: body.meaningOfSignature,
          reauthMechanism: body.reauthMechanism,
          challengeId: body.challengeId,
          challengeToken: body.challengeToken,
          password: body.password,
          reauthProofToken: body.reauthProofToken,
          ipAddress: getRequestSourceIp(req),
          userAgent: getRequestUserAgent(req),
          correlationId: req.correlationId,
          fitJwksResolver: jwksResolver,
          logger: req.log,
        });

        return reply.status(200).send({
          ...signatureResult,
          meaningOfSignature: signatureResult.meaning,
        });
      } catch (err) {
        return sendSafeDomainError(req, reply, err, SIGNATURE_DOMAIN_ERRORS);
      }
    }
  );
}

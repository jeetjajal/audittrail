import crypto from 'crypto';
import { PoolClient } from 'pg';
import { jwtVerify } from 'jose';
import {
  AuthConfig,
  AuthContext,
  PasswordService,
  TenantTransactionRunner,
  constantTimeEqual,
  generateOpaqueToken,
  hashTokenSha256,
  logSecurityEvent,
} from '../auth';
import { config } from '../config';
import { FitJwksKeyResolver } from '../middleware/fit-verifier';
import { withTenantTransaction } from '../middleware/tenant-context';
import { AuditService, canonicalizeJson } from './audit-service';

export type SignatureMeaning = 'AUTHORED' | 'REVIEWED' | 'APPROVED' | 'VERIFIED';
export type ReauthMechanism =
  | 'PASSWORD_STEP_UP'
  | 'MFA_TOTP'
  | 'FIDO2_PASSKEY'
  | 'ATLASSIAN_REAUTH_JWT';

export interface CreateChallengeInput {
  organizationId: string;
  authContext: AuthContext;
  approvalStepId: string;
  meaningOfSignature: SignatureMeaning;
  reauthMechanism: ReauthMechanism;
  ipAddress?: string;
  correlationId?: string;
  runInTenantTx?: TenantTransactionRunner;
}

export interface IssuedSignatureChallenge {
  challengeId: string;
  challengeToken: string;
  approvalStepId: string;
  targetEntityType: 'INCIDENT' | 'INVESTIGATION' | 'CAPA';
  targetEntityId: string;
  meaningOfSignature: SignatureMeaning;
  reauthMechanism: ReauthMechanism;
  recordDigestSha256: string;
  expiresAt: string;
  maxAttempts: number;
}

export interface ExecuteSignatureInput {
  organizationId: string;
  authContext: AuthContext;
  approvalStepId: string;
  meaningOfSignature: SignatureMeaning;
  reauthMechanism: ReauthMechanism;
  challengeId?: string;
  challengeToken?: string;
  password?: string;
  reauthProofToken?: string;
  ipAddress?: string;
  userAgent?: string;
  correlationId?: string;
  notes?: string;
  authConfig?: AuthConfig;
  fitJwksResolver?: FitJwksKeyResolver;
  runInTenantTx?: TenantTransactionRunner;
  logger?: {
    info: (obj: Record<string, unknown>, msg?: string) => void;
    warn: (obj: Record<string, unknown>, msg?: string) => void;
    error: (obj: Record<string, unknown>, msg?: string) => void;
  };
}

export interface ExecutedSignatureResult {
  signatureId: string;
  signerId: string;
  signerName: string;
  meaning: SignatureMeaning;
  reauthMechanism: ReauthMechanism;
  reauthChallengeId: string;
  signedAt: string;
  recordDigestSha256: string;
  signatureManifestHash: string;
  stepStatus: 'COMPLETED';
  workflowStatus: 'IN_PROGRESS' | 'APPROVED';
}

export const SIGNATURE_DOMAIN_ERRORS = {
  APPROVAL_STEP_NOT_FOUND: {
    status: 404,
    code: 'APPROVAL_STEP_NOT_FOUND',
    message: 'Approval step not found',
  },
  TARGET_ENTITY_NOT_FOUND: {
    status: 404,
    code: 'TARGET_ENTITY_NOT_FOUND',
    message: 'Target quality record for signature no longer exists',
  },
  WORKFLOW_NOT_IN_PROGRESS: {
    status: 409,
    code: 'WORKFLOW_NOT_IN_PROGRESS',
    message: 'Approval workflow is no longer active',
  },
  APPROVAL_STEP_ALREADY_COMPLETED: {
    status: 409,
    code: 'APPROVAL_STEP_ALREADY_COMPLETED',
    message: 'Approval step has already been signed and completed',
  },
  APPROVAL_STEP_NOT_PENDING: {
    status: 409,
    code: 'APPROVAL_STEP_NOT_PENDING',
    message: 'Approval step is not in PENDING state',
  },
  APPROVAL_STEP_OUT_OF_SEQUENCE: {
    status: 409,
    code: 'APPROVAL_STEP_OUT_OF_SEQUENCE',
    message: 'Earlier required workflow approval steps must be completed first',
  },
  SIGNER_NOT_AUTHORIZED_FOR_STEP_ROLE: {
    status: 403,
    code: 'SIGNER_NOT_AUTHORIZED_FOR_STEP_ROLE',
    message: 'Authenticated user does not hold the role required for this approval step',
  },
  SIGNER_INACTIVE: {
    status: 403,
    code: 'SIGNER_INACTIVE',
    message: 'Signer account is not active',
  },
  SOD_VIOLATION: {
    status: 403,
    code: 'SOD_VIOLATION',
    message: 'Separation of duties prohibits authoring/owning and approving the same quality record or signing multiple steps',
  },
  INVALID_REAUTH_MECHANISM: {
    status: 400,
    code: 'INVALID_REAUTH_MECHANISM',
    message: 'Requested re-authentication mechanism is not permitted for your authentication session',
  },
  PASSWORD_CREDENTIAL_REQUIRED: {
    status: 400,
    code: 'PASSWORD_CREDENTIAL_REQUIRED',
    message: 'User has no enrolled password credential for PASSWORD_STEP_UP',
  },
  CHALLENGE_REQUIRED: {
    status: 400,
    code: 'CHALLENGE_REQUIRED',
    message: 'A valid challengeId and challengeToken from POST /api/v1/signatures/challenges are required',
  },
  CHALLENGE_NOT_FOUND: {
    status: 404,
    code: 'CHALLENGE_NOT_FOUND',
    message: 'Signature re-authentication challenge not found',
  },
  CHALLENGE_NOT_ACTIVE: {
    status: 409,
    code: 'CHALLENGE_NOT_ACTIVE',
    message: 'Signature challenge is already consumed, revoked, or expired',
  },
  CHALLENGE_EXPIRED: {
    status: 401,
    code: 'CHALLENGE_EXPIRED',
    message: 'Signature re-authentication challenge has expired',
  },
  CHALLENGE_LOCKED: {
    status: 423,
    code: 'CHALLENGE_LOCKED',
    message: 'Signature re-authentication challenge locked after maximum failed attempts',
  },
  CHALLENGE_BINDING_MISMATCH: {
    status: 403,
    code: 'CHALLENGE_BINDING_MISMATCH',
    message: 'Challenge binding does not match signer, step, meaning, or mechanism',
  },
  RECORD_CHANGED_SINCE_CHALLENGE: {
    status: 409,
    code: 'RECORD_CHANGED_SINCE_CHALLENGE',
    message: 'Target record changed after challenge issuance; issue a fresh challenge before signing',
  },
  INVALID_REAUTHENTICATION_PROOF: {
    status: 401,
    code: 'INVALID_REAUTHENTICATION_PROOF',
    message: 'Step-up re-authentication verification failed',
  },
};

interface StepContextRow {
  step_id: string;
  workflow_id: string;
  step_order: number;
  step_name: string;
  step_status: string;
  required_role_id: string;
  entity_type: 'INCIDENT' | 'INVESTIGATION' | 'CAPA';
  entity_id: string;
  workflow_type: string;
  current_step: number;
  workflow_status: string;
}

export class SignatureService {
  private static async fetchTargetEntityDigest(
    client: PoolClient,
    organizationId: string,
    entityType: 'INCIDENT' | 'INVESTIGATION' | 'CAPA',
    entityId: string
  ): Promise<{ row: Record<string, unknown>; digest: string }> {
    let tableName: 'capas' | 'incidents' | 'investigations';
    if (entityType === 'CAPA') {
      tableName = 'capas';
    } else if (entityType === 'INCIDENT') {
      tableName = 'incidents';
    } else if (entityType === 'INVESTIGATION') {
      tableName = 'investigations';
    } else {
      throw new Error('TARGET_ENTITY_NOT_FOUND');
    }

    const res = await client.query<Record<string, unknown>>(
      `SELECT * FROM ${tableName} WHERE organization_id = $1 AND id = $2;`,
      [organizationId, entityId]
    );
    if (res.rows.length === 0) {
      throw new Error('TARGET_ENTITY_NOT_FOUND');
    }

    const row = res.rows[0];
    const digest = crypto.createHash('sha256').update(canonicalizeJson(row)).digest('hex');
    return { row, digest };
  }

  private static async validateStepAndSigner(
    client: PoolClient,
    organizationId: string,
    stepId: string,
    signerId: string,
    meaning: SignatureMeaning
  ): Promise<{
    step: StepContextRow;
    signer: { id: string; full_name: string; job_title: string | null };
    entityRow: Record<string, unknown>;
    recordDigestSha256: string;
  }> {
    const stepRes = await client.query<StepContextRow>(
      `SELECT s.id AS step_id, s.workflow_id, s.step_order, s.step_name,
              s.status AS step_status, s.required_role_id,
              w.entity_type, w.entity_id, w.workflow_type, w.current_step,
              w.status AS workflow_status
       FROM approval_steps s
       JOIN approval_workflows w
         ON s.organization_id = w.organization_id AND s.workflow_id = w.id
       WHERE s.organization_id = $1 AND s.id = $2
       FOR UPDATE OF s, w;`,
      [organizationId, stepId]
    );

    if (stepRes.rows.length === 0) {
      throw new Error('APPROVAL_STEP_NOT_FOUND');
    }
    const step = stepRes.rows[0];

    if (step.workflow_status !== 'IN_PROGRESS') {
      throw new Error('WORKFLOW_NOT_IN_PROGRESS');
    }
    if (step.step_status === 'COMPLETED') {
      throw new Error('APPROVAL_STEP_ALREADY_COMPLETED');
    }
    if (step.step_status !== 'PENDING') {
      throw new Error('APPROVAL_STEP_NOT_PENDING');
    }

    // Sequential step gating: all earlier steps must already be COMPLETED and step_order must match current_step
    const priorIncomplete = await client.query(
      `SELECT 1
       FROM approval_steps
       WHERE organization_id = $1
         AND workflow_id = $2
         AND step_order < $3
         AND status <> 'COMPLETED'
       LIMIT 1;`,
      [organizationId, step.workflow_id, step.step_order]
    );
    if (priorIncomplete.rows.length > 0 || Number(step.step_order) !== Number(step.current_step)) {
      throw new Error('APPROVAL_STEP_OUT_OF_SEQUENCE');
    }

    // Verify caller is an active user holding the step's required role
    const signerRes = await client.query<{ id: string; full_name: string; job_title: string | null }>(
      `SELECT u.id, u.full_name, u.job_title
       FROM users u
       JOIN user_roles ur ON u.organization_id = ur.organization_id AND u.id = ur.user_id
       WHERE u.organization_id = $1
         AND u.id = $2
         AND u.is_active = TRUE
         AND ur.role_id = $3
       LIMIT 1;`,
      [organizationId, signerId, step.required_role_id]
    );
    if (signerRes.rows.length === 0) {
      const activeUser = await client.query(
        'SELECT 1 FROM users WHERE organization_id = $1 AND id = $2 AND is_active = TRUE;',
        [organizationId, signerId]
      );
      if (activeUser.rows.length === 0) {
        throw new Error('SIGNER_INACTIVE');
      }
      throw new Error('SIGNER_NOT_AUTHORIZED_FOR_STEP_ROLE');
    }
    const signer = signerRes.rows[0];

    const { row: entityRow, digest: recordDigestSha256 } = await SignatureService.fetchTargetEntityDigest(
      client,
      organizationId,
      step.entity_type,
      step.entity_id
    );

    // Separation of Duties (SoD): disallow self-approval by owner/reporter and duplicate signing in the same workflow
    if (step.entity_type === 'CAPA' && entityRow.owner_id === signerId) {
      throw new Error('SOD_VIOLATION');
    }
    if (
      step.entity_type === 'INVESTIGATION' &&
      meaning === 'APPROVED' &&
      entityRow.lead_investigator_id === signerId
    ) {
      throw new Error('SOD_VIOLATION');
    }
    if (
      step.entity_type === 'INCIDENT' &&
      meaning === 'APPROVED' &&
      entityRow.reported_by_id === signerId
    ) {
      throw new Error('SOD_VIOLATION');
    }

    const priorSignatureInWorkflow = await client.query(
      `SELECT 1
       FROM electronic_signatures es
       JOIN approval_steps st
         ON es.organization_id = st.organization_id AND es.approval_step_id = st.id
       WHERE es.organization_id = $1
         AND st.workflow_id = $2
         AND es.signer_id = $3
       LIMIT 1;`,
      [organizationId, step.workflow_id, signerId]
    );
    if (priorSignatureInWorkflow.rows.length > 0) {
      throw new Error('SOD_VIOLATION');
    }

    return { step, signer, entityRow, recordDigestSha256 };
  }

  private static validateMechanismForSession(
    authContext: AuthContext,
    mechanism: ReauthMechanism
  ): void {
    if (mechanism === 'MFA_TOTP' || mechanism === 'FIDO2_PASSKEY') {
      throw new Error('INVALID_REAUTH_MECHANISM');
    }
    if (authContext.authMethod === 'EMAIL_PASSWORD' && mechanism !== 'PASSWORD_STEP_UP') {
      throw new Error('INVALID_REAUTH_MECHANISM');
    }
  }

  public static async createStepUpChallenge(
    input: CreateChallengeInput
  ): Promise<IssuedSignatureChallenge> {
    SignatureService.validateMechanismForSession(input.authContext, input.reauthMechanism);

    const runTx =
      input.runInTenantTx ??
      ((orgId, callback) => withTenantTransaction(orgId, callback));

    return runTx(input.organizationId, async (client) => {
      const { step, signer, recordDigestSha256 } = await SignatureService.validateStepAndSigner(
        client,
        input.organizationId,
        input.approvalStepId,
        signerIdOrThrow(input.authContext),
        input.meaningOfSignature
      );

      if (input.reauthMechanism === 'PASSWORD_STEP_UP') {
        const credRes = await client.query(
          'SELECT user_id FROM user_password_credentials WHERE organization_id = $1 AND user_id = $2 LIMIT 1;',
          [input.organizationId, signer.id]
        );
        if (credRes.rows.length === 0) {
          throw new Error('PASSWORD_CREDENTIAL_REQUIRED');
        }
      }

      // Supersede prior ACTIVE challenges for this user/step cleanly
      await client.query(
        `UPDATE signature_reauth_challenges
         SET status = 'REVOKED', revoke_reason = 'SUPERSEDED'
         WHERE organization_id = $1
           AND user_id = $2
           AND approval_step_id = $3
           AND status = 'ACTIVE';`,
        [input.organizationId, signer.id, input.approvalStepId]
      );

      const challengeToken = generateOpaqueToken(32);
      const challengeTokenHash = hashTokenSha256(challengeToken);
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
      const maxAttempts = 3;

      const insertRes = await client.query<{ id: string; expires_at: Date }>(
        `INSERT INTO signature_reauth_challenges (
           organization_id, user_id, approval_step_id, purpose,
           target_entity_type, target_entity_id, meaning_of_signature,
           reauth_mechanism, record_digest_sha256, challenge_token_hash,
           max_attempts, expires_at, issued_ip_address
         ) VALUES (
           $1, $2, $3, 'APPROVAL_STEP_SIGNATURE',
           $4, $5, $6,
           $7, $8, $9,
           $10, $11, $12::inet
         )
         RETURNING id, expires_at;`,
        [
          input.organizationId,
          signer.id,
          input.approvalStepId,
          step.entity_type,
          step.entity_id,
          input.meaningOfSignature,
          input.reauthMechanism,
          recordDigestSha256,
          challengeTokenHash,
          maxAttempts,
          expiresAt.toISOString(),
          input.ipAddress || null,
        ]
      );

      const challengeId = insertRes.rows[0].id;

      await AuditService.recordAuditEvent(client, {
        organizationId: input.organizationId,
        entityName: 'signature_reauth_challenges',
        entityId: challengeId,
        action: 'INSERT',
        actorId: signer.id,
        correlationId: input.correlationId,
        reasonForChange: `Issued 21 CFR Part 11 ${input.reauthMechanism} challenge for step ${input.approvalStepId}`,
        afterState: {
          challengeId,
          approvalStepId: input.approvalStepId,
          meaningOfSignature: input.meaningOfSignature,
          reauthMechanism: input.reauthMechanism,
          recordDigestSha256,
        },
        ipAddress: input.ipAddress,
      });

      return {
        challengeId,
        challengeToken,
        approvalStepId: input.approvalStepId,
        targetEntityType: step.entity_type,
        targetEntityId: step.entity_id,
        meaningOfSignature: input.meaningOfSignature,
        reauthMechanism: input.reauthMechanism,
        recordDigestSha256,
        expiresAt: new Date(insertRes.rows[0].expires_at).toISOString(),
        maxAttempts,
      };
    });
  }

  private static async recordFailedChallengeAttempt(
    runTx: TenantTransactionRunner,
    organizationId: string,
    challengeId: string
  ): Promise<boolean> {
    return runTx(organizationId, async (client) => {
      const res = await client.query<{
        status: string;
        failed_attempts: number;
        max_attempts: number;
      }>(
        `SELECT status, failed_attempts, max_attempts
         FROM signature_reauth_challenges
         WHERE organization_id = $1 AND id = $2
         FOR UPDATE;`,
        [organizationId, challengeId]
      );
      if (res.rows.length === 0 || res.rows[0].status !== 'ACTIVE') {
        return false;
      }

      const nextAttempts = Number(res.rows[0].failed_attempts) + 1;
      const shouldLock = nextAttempts >= Number(res.rows[0].max_attempts);
      await client.query(
        `UPDATE signature_reauth_challenges
         SET failed_attempts = $3,
             status = $4,
             revoke_reason = $5
         WHERE organization_id = $1 AND id = $2;`,
        [
          organizationId,
          challengeId,
          nextAttempts,
          shouldLock ? 'REVOKED' : 'ACTIVE',
          shouldLock ? 'MAX_ATTEMPTS_EXCEEDED' : null,
        ]
      );
      return shouldLock;
    });
  }

  public static async executeApprovalSignature(
    input: ExecuteSignatureInput
  ): Promise<ExecutedSignatureResult> {
    SignatureService.validateMechanismForSession(input.authContext, input.reauthMechanism);

    if (!input.challengeId || !input.challengeToken) {
      throw new Error('CHALLENGE_REQUIRED');
    }

    const authCfg = input.authConfig ?? config.auth;
    const runTx =
      input.runInTenantTx ??
      ((orgId, callback) => withTenantTransaction(orgId, callback));
    const actorId = signerIdOrThrow(input.authContext);
    const providedTokenHash = hashTokenSha256(input.challengeToken);

    // Step 1: Pre-verify challenge metadata and step-up proof outside the final atomic mutation TX
    // so failed attempts persist cleanly even if verification throws.
    const challengeSnapshot = await runTx(input.organizationId, async (client) => {
      const chRes = await client.query<{
        id: string;
        user_id: string;
        approval_step_id: string;
        meaning_of_signature: SignatureMeaning;
        reauth_mechanism: ReauthMechanism;
        record_digest_sha256: string;
        challenge_token_hash: string;
        failed_attempts: number;
        max_attempts: number;
        status: string;
        expires_at: Date;
      }>(
        `SELECT id, user_id, approval_step_id, meaning_of_signature, reauth_mechanism,
                record_digest_sha256, challenge_token_hash, failed_attempts, max_attempts,
                status, expires_at
         FROM signature_reauth_challenges
         WHERE organization_id = $1 AND id = $2;`,
        [input.organizationId, input.challengeId]
      );
      if (chRes.rows.length === 0) {
        throw new Error('CHALLENGE_NOT_FOUND');
      }
      const ch = chRes.rows[0];

      let passwordHash: string | null = null;
      if (input.reauthMechanism === 'PASSWORD_STEP_UP') {
        const credRes = await client.query<{ password_hash: string }>(
          `SELECT password_hash FROM user_password_credentials
           WHERE organization_id = $1 AND user_id = $2 LIMIT 1;`,
          [input.organizationId, actorId]
        );
        passwordHash = credRes.rows[0]?.password_hash ?? null;
      }

      return { ch, passwordHash };
    });

    const { ch, passwordHash } = challengeSnapshot;
    if (ch.status !== 'ACTIVE') {
      throw new Error(ch.status === 'EXPIRED' ? 'CHALLENGE_EXPIRED' : 'CHALLENGE_NOT_ACTIVE');
    }
    if (new Date(ch.expires_at).getTime() <= Date.now()) {
      throw new Error('CHALLENGE_EXPIRED');
    }
    if (Number(ch.failed_attempts) >= Number(ch.max_attempts)) {
      throw new Error('CHALLENGE_LOCKED');
    }
    if (
      ch.user_id !== actorId ||
      ch.approval_step_id !== input.approvalStepId ||
      ch.meaning_of_signature !== input.meaningOfSignature ||
      ch.reauth_mechanism !== input.reauthMechanism
    ) {
      throw new Error('CHALLENGE_BINDING_MISMATCH');
    }

    let proofVerified = false;
    if (input.reauthMechanism === 'PASSWORD_STEP_UP') {
      if (!passwordHash) {
        throw new Error('PASSWORD_CREDENTIAL_REQUIRED');
      }
      if (!input.password || input.password.length === 0) {
        proofVerified = false;
      } else {
        const passwordService = new PasswordService(authCfg.argon2);
        const tokenMatch = constantTimeEqual(providedTokenHash, ch.challenge_token_hash);
        const pwMatch = await passwordService.verifyPassword(passwordHash, input.password);
        proofVerified = tokenMatch && pwMatch;
      }
    } else if (input.reauthMechanism === 'ATLASSIAN_REAUTH_JWT') {
      const tokenMatch = constantTimeEqual(providedTokenHash, ch.challenge_token_hash);
      if (tokenMatch && input.reauthProofToken && input.fitJwksResolver) {
        try {
          const { payload } = await jwtVerify(input.reauthProofToken, input.fitJwksResolver, {
            algorithms: ['RS256'],
            issuer: 'forge/invocation-token',
            audience: config.forgeAppAri,
            maxTokenAge: '300s',
          });
          const appId = (payload.app as { id?: string } | undefined)?.id;
          const principalAccountId = (payload.principal as { accountId?: string } | undefined)
            ?.accountId;
          const installationId = (payload.installation as { id?: string } | undefined)?.id;
          proofVerified =
            appId === config.forgeAppId &&
            typeof installationId === 'string' &&
            installationId === input.authContext.atlassian?.installationId &&
            typeof principalAccountId === 'string' &&
            principalAccountId === input.authContext.atlassian?.accountId;
        } catch {
          proofVerified = false;
        }
      }
    }

    if (!proofVerified) {
      const locked = await SignatureService.recordFailedChallengeAttempt(
        runTx,
        input.organizationId,
        input.challengeId
      );
      if (input.logger) {
        logSecurityEvent(input.logger, {
          eventType: 'SIGNATURE_STEPUP_FAILED',
          outcome: 'FAILURE',
          authMethod: input.authContext.authMethod,
          organizationId: input.organizationId,
          actorId,
          correlationId: input.correlationId,
          reason: locked ? 'CHALLENGE_LOCKED' : 'INVALID_REAUTHENTICATION_PROOF',
        });
      }
      throw new Error(locked ? 'CHALLENGE_LOCKED' : 'INVALID_REAUTHENTICATION_PROOF');
    }

    // Step 2: Consume challenge + insert electronic_signature atomically in ONE PostgreSQL transaction
    return runTx(input.organizationId, async (client) => {
      const { step, signer, recordDigestSha256 } = await SignatureService.validateStepAndSigner(
        client,
        input.organizationId,
        input.approvalStepId,
        actorId,
        input.meaningOfSignature
      );

      const lockedChRes = await client.query<{
        id: string;
        status: string;
        expires_at: Date;
        record_digest_sha256: string;
        challenge_token_hash: string;
      }>(
        `SELECT id, status, expires_at, record_digest_sha256, challenge_token_hash
         FROM signature_reauth_challenges
         WHERE organization_id = $1 AND id = $2
         FOR UPDATE;`,
        [input.organizationId, input.challengeId]
      );
      if (lockedChRes.rows.length === 0) {
        throw new Error('CHALLENGE_NOT_FOUND');
      }
      const lockedCh = lockedChRes.rows[0];
      if (lockedCh.status !== 'ACTIVE') {
        throw new Error('CHALLENGE_NOT_ACTIVE');
      }
      if (new Date(lockedCh.expires_at).getTime() <= Date.now()) {
        throw new Error('CHALLENGE_EXPIRED');
      }
      if (!constantTimeEqual(providedTokenHash, lockedCh.challenge_token_hash)) {
        throw new Error('INVALID_REAUTHENTICATION_PROOF');
      }
      if (lockedCh.record_digest_sha256 !== recordDigestSha256) {
        throw new Error('RECORD_CHANGED_SINCE_CHALLENGE');
      }

      // Consume challenge inside this same transaction (trigger stamps consumed_at & consumed_xid)
      await client.query(
        `UPDATE signature_reauth_challenges
         SET status = 'CONSUMED', consumed_ip_address = $3::inet
         WHERE organization_id = $1 AND id = $2;`,
        [input.organizationId, lockedCh.id, input.ipAddress || null]
      );

      const signedAt = new Date().toISOString();
      const ipAddress = input.ipAddress || '127.0.0.1';
      const userAgent = input.userAgent || 'AuditTrail-Client';
      const manifestPayload = `${signer.id}|${signedAt}|${recordDigestSha256}|${input.meaningOfSignature}|${input.reauthMechanism}|${lockedCh.id}`;
      const signatureManifestHash = crypto.createHash('sha256').update(manifestPayload).digest('hex');

      const sigRes = await client.query<{ id: string; signed_at: Date }>(
        `INSERT INTO electronic_signatures (
           organization_id, approval_step_id, signer_id, signer_name_snapshot, signer_title_snapshot,
           meaning_of_signature, reauth_mechanism, reauth_challenge_id, signed_at,
           ip_address, user_agent, record_digest_sha256, signature_manifest_hash
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::inet, $11, $12, $13)
         RETURNING id, signed_at;`,
        [
          input.organizationId,
          input.approvalStepId,
          signer.id,
          signer.full_name,
          signer.job_title || 'Authorized Quality Representative',
          input.meaningOfSignature,
          input.reauthMechanism,
          lockedCh.id,
          signedAt,
          ipAddress,
          userAgent,
          recordDigestSha256,
          signatureManifestHash,
        ]
      );
      const signature = sigRes.rows[0];

      await client.query(
        `UPDATE approval_steps SET status = 'COMPLETED' WHERE organization_id = $1 AND id = $2;`,
        [input.organizationId, input.approvalStepId]
      );

      const nextPendingRes = await client.query<{ min_next_step: number | null }>(
        `SELECT MIN(step_order) AS min_next_step
         FROM approval_steps
         WHERE organization_id = $1 AND workflow_id = $2 AND status = 'PENDING';`,
        [input.organizationId, step.workflow_id]
      );
      const minNextStep = nextPendingRes.rows[0]?.min_next_step;
      let workflowStatus: 'IN_PROGRESS' | 'APPROVED' = 'IN_PROGRESS';

      if (minNextStep === null || minNextStep === undefined) {
        workflowStatus = 'APPROVED';
        await client.query(
          `UPDATE approval_workflows
           SET status = 'APPROVED'
           WHERE organization_id = $1 AND id = $2;`,
          [input.organizationId, step.workflow_id]
        );
      } else {
        await client.query(
          `UPDATE approval_workflows
           SET current_step = $3
           WHERE organization_id = $1 AND id = $2;`,
          [input.organizationId, step.workflow_id, Number(minNextStep)]
        );
      }

      await AuditService.recordAuditEvent(client, {
        organizationId: input.organizationId,
        entityName: 'electronic_signatures',
        entityId: signature.id,
        action: 'APPROVE',
        actorId: signer.id,
        correlationId: input.correlationId,
        reasonForChange: `Executed 21 CFR Part 11 Electronic Signature (${input.meaningOfSignature})`,
        afterState: {
          signatureId: signature.id,
          approvalStepId: input.approvalStepId,
          challengeId: lockedCh.id,
          meaning: input.meaningOfSignature,
          reauthMechanism: input.reauthMechanism,
          recordDigestSha256,
          workflowStatus,
        },
        ipAddress: input.ipAddress,
      });

      return {
        signatureId: signature.id,
        signerId: signer.id,
        signerName: signer.full_name,
        meaning: input.meaningOfSignature,
        reauthMechanism: input.reauthMechanism,
        reauthChallengeId: lockedCh.id,
        signedAt: new Date(signature.signed_at).toISOString(),
        recordDigestSha256,
        signatureManifestHash,
        stepStatus: 'COMPLETED',
        workflowStatus,
      };
    });
  }
}

function signerIdOrThrow(authContext: AuthContext): string {
  if (!authContext.actorId) {
    throw new Error('SIGNER_INACTIVE');
  }
  return authContext.actorId;
}

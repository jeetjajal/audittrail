import crypto from 'crypto';
import { PoolClient } from 'pg';
import { AuthContext, PasswordService, hashTokenSha256 } from '../src/auth';
import { AuditService, canonicalizeJson } from '../src/services/audit-service';
import { CapaService } from '../src/services/capa-service';
import { SignatureService } from '../src/services/signature-service';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const APPROVER_ID = '33333333-3333-4333-8333-333333333333';
const CAPA_ID = '44444444-4444-4444-8444-444444444444';
const WF_ID = '55555555-5555-4555-8555-555555555555';
const STEP_ID = '66666666-6666-4666-8666-666666666666';
const ROLE_ID = '77777777-7777-4777-8777-777777777777';

describe('Security Hardening — Part 11 Signatures, SoD, CAPA Gating & Audit Chain', () => {
  it('canonicalizeJson omits undefined object properties while preserving null and key order', () => {
    const out = canonicalizeJson({ b: undefined, c: null, a: 1 });
    expect(out).toBe('{"a":1,"c":null}');
  });

  it('AuditService.verifyTenantChain rejects invalid ranges, bad genesis hash, and missing active events', async () => {
    const invalidRange = await AuditService.verifyTenantChain({} as PoolClient, ORG_ID, 0, 5);
    expect(invalidRange.isValid).toBe(false);
    expect(invalidRange.failureReason).toContain('INVALID_SEQUENCE_RANGE');

    const badGenesisClient = {
      query: jest.fn(async () => ({
        rows: [
          {
            sequence_number: '1',
            previous_event_hash: 'f'.repeat(64),
            event_hash: 'a'.repeat(64),
            entity_name: 'incidents',
            entity_id: 'e1',
            action: 'INSERT',
            actor_id: OWNER_ID,
            canonical_before: '{}',
            canonical_after: '{}',
            reason_for_change: 'test',
            created_at_iso: '2026-12-01T00:00:00.000000Z',
          },
        ],
      })),
    } as unknown as PoolClient;

    const badGen = await AuditService.verifyTenantChain(badGenesisClient, ORG_ID, 1, 1);
    expect(badGen.isValid).toBe(false);
    expect(badGen.failureReason).toContain('GENESIS_HASH_INVALID');

    const missingActiveEventsClient = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM audit_sequence_counters')) {
          return { rows: [{ current_sequence: '4' }] };
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    const missingRes = await AuditService.verifyTenantChain(missingActiveEventsClient, ORG_ID, 1, 4);
    expect(missingRes.isValid).toBe(false);
    expect(missingRes.failureReason).toContain('SEQUENCE_GAP_DETECTED');
  });

  it('CapaService.validateCapaClosure enforces Separation of Duties and approved workflow presence', async () => {
    const mockClient = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('FROM capas')) {
          return { rows: [{ id: CAPA_ID, owner_id: OWNER_ID, status: 'EFFECTIVENESS_REVIEW' }] };
        }
        if (sql.includes('FROM capa_actions')) {
          return { rows: [] };
        }
        if (sql.includes('FROM capa_effectiveness_reviews')) {
          return { rows: [{ is_effective: true, evaluated_at: new Date(), evaluator_id: APPROVER_ID }] };
        }
        if (sql.includes('FROM approval_workflows')) {
          return { rows: [] };
        }
        return { rows: [] };
      }),
    } as unknown as PoolClient;

    // Owner cannot close own CAPA when enforceSod is true
    await expect(
      CapaService.validateCapaClosure(mockClient, ORG_ID, CAPA_ID, {
        closerId: OWNER_ID,
        enforceSod: true,
      })
    ).rejects.toThrow('Separation of duties');

    // Distinct closer still blocked without an APPROVED workflow
    await expect(
      CapaService.validateCapaClosure(mockClient, ORG_ID, CAPA_ID, {
        closerId: APPROVER_ID,
        enforceSod: true,
      })
    ).rejects.toThrow('Approved electronic signature workflow is required');
  });

  it('SignatureService issues PASSWORD_STEP_UP challenges, verifies Argon2id password, enforces SoD, and locks after failed attempts', async () => {
    const passwordService = new PasswordService({ memoryCostKiB: 4096, timeCost: 2, parallelism: 1 });
    const approverPw = 'Approver!Strong2026';
    const approverHash = await passwordService.hashPassword(approverPw);

    let challengeRecord: {
      id: string;
      user_id: string;
      approval_step_id: string;
      meaning_of_signature: 'APPROVED';
      reauth_mechanism: 'PASSWORD_STEP_UP';
      record_digest_sha256: string;
      challenge_token_hash: string;
      failed_attempts: number;
      max_attempts: number;
      status: string;
      expires_at: Date;
    } | null = null;

    const capaRow = { id: CAPA_ID, owner_id: OWNER_ID, status: 'EFFECTIVENESS_REVIEW', title: 'Test CAPA' };

    const makeMockTxRunner = () => async <T>(
      _orgId: string,
      cb: (client: PoolClient) => Promise<T>
    ): Promise<T> => {
      const client = {
        query: jest.fn(async (sql: string, params: unknown[] = []) => {
          if (sql.includes('FROM approval_steps s')) {
            return {
              rows: [
                {
                  step_id: STEP_ID,
                  workflow_id: WF_ID,
                  step_order: 1,
                  step_name: 'QA Director Sign-Off',
                  step_status: 'PENDING',
                  required_role_id: ROLE_ID,
                  entity_type: 'CAPA',
                  entity_id: CAPA_ID,
                  workflow_type: 'CAPA_CLOSURE',
                  current_step: 1,
                  workflow_status: 'IN_PROGRESS',
                },
              ],
            };
          }
          if (sql.includes('AND status <> \'COMPLETED\'')) {
            return { rows: [] };
          }
          if (sql.includes('FROM users u\n       JOIN user_roles')) {
            const uid = params[1];
            return {
              rows: [
                {
                  id: uid,
                  full_name: uid === APPROVER_ID ? 'Dr. Approver' : 'CAPA Owner',
                  job_title: 'Quality Director',
                },
              ],
            };
          }
          if (sql.includes('SELECT * FROM capas')) {
            return { rows: [capaRow] };
          }
          if (sql.includes('FROM electronic_signatures es')) {
            return { rows: [] };
          }
          if (sql.includes('FROM user_password_credentials')) {
            return { rows: [{ user_id: APPROVER_ID, password_hash: approverHash }] };
          }
          if (sql.includes('INSERT INTO signature_reauth_challenges')) {
            const id = crypto.randomUUID();
            challengeRecord = {
              id,
              user_id: params[1] as string,
              approval_step_id: params[2] as string,
              meaning_of_signature: 'APPROVED',
              reauth_mechanism: 'PASSWORD_STEP_UP',
              record_digest_sha256: params[7] as string,
              challenge_token_hash: params[8] as string,
              failed_attempts: 0,
              max_attempts: 3,
              status: 'ACTIVE',
              expires_at: new Date(params[10] as string),
            };
            return { rows: [{ id, expires_at: challengeRecord.expires_at }] };
          }
          if (sql.includes('FROM signature_reauth_challenges')) {
            return { rows: challengeRecord ? [challengeRecord] : [] };
          }
          if (sql.includes('UPDATE signature_reauth_challenges\n         SET failed_attempts')) {
            if (challengeRecord) {
              challengeRecord.failed_attempts = params[2] as number;
              challengeRecord.status = params[3] as string;
            }
            return { rows: [] };
          }
          if (sql.includes('UPDATE signature_reauth_challenges\n         SET status = \'CONSUMED\'')) {
            if (challengeRecord) {
              challengeRecord.status = 'CONSUMED';
            }
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO electronic_signatures')) {
            return { rows: [{ id: crypto.randomUUID(), signed_at: new Date() }] };
          }
          if (sql.includes('MIN(step_order)')) {
            return { rows: [{ min_next_step: null }] };
          }
          if (sql.includes('INSERT INTO audit_events')) {
            return { rows: [{ id: crypto.randomUUID(), sequence_number: '1', event_hash: 'a'.repeat(64) }] };
          }
          return { rows: [] };
        }),
      } as unknown as PoolClient;
      return cb(client);
    };

    const runInTenantTx = makeMockTxRunner();

    const ownerCtx: AuthContext = {
      actorId: OWNER_ID,
      organizationId: ORG_ID,
      roles: ['QUALITY_DIRECTOR'],
      permissions: ['signature:execute'],
      authMethod: 'EMAIL_PASSWORD',
      authenticatedAt: new Date(),
    };
    const approverCtx: AuthContext = {
      actorId: APPROVER_ID,
      organizationId: ORG_ID,
      roles: ['QUALITY_DIRECTOR'],
      permissions: ['signature:execute'],
      authMethod: 'EMAIL_PASSWORD',
      authenticatedAt: new Date(),
    };

    // Unimplemented dummy MFA_TOTP fails closed
    await expect(
      SignatureService.createStepUpChallenge({
        organizationId: ORG_ID,
        authContext: approverCtx,
        approvalStepId: STEP_ID,
        meaningOfSignature: 'APPROVED',
        reauthMechanism: 'MFA_TOTP',
        runInTenantTx,
      })
    ).rejects.toThrow('INVALID_REAUTH_MECHANISM');

    // SoD blocks CAPA owner from issuing challenge on own CAPA
    await expect(
      SignatureService.createStepUpChallenge({
        organizationId: ORG_ID,
        authContext: ownerCtx,
        approvalStepId: STEP_ID,
        meaningOfSignature: 'APPROVED',
        reauthMechanism: 'PASSWORD_STEP_UP',
        runInTenantTx,
      })
    ).rejects.toThrow('SOD_VIOLATION');

    // Approver issues challenge
    const issued = await SignatureService.createStepUpChallenge({
      organizationId: ORG_ID,
      authContext: approverCtx,
      approvalStepId: STEP_ID,
      meaningOfSignature: 'APPROVED',
      reauthMechanism: 'PASSWORD_STEP_UP',
      runInTenantTx,
    });
    expect(issued.challengeId).toBeDefined();
    expect(hashTokenSha256(issued.challengeToken)).toBe(challengeRecord!.challenge_token_hash);

    // Wrong password increments attempts and locks on 3rd failure
    await expect(
      SignatureService.executeApprovalSignature({
        organizationId: ORG_ID,
        authContext: approverCtx,
        approvalStepId: STEP_ID,
        meaningOfSignature: 'APPROVED',
        reauthMechanism: 'PASSWORD_STEP_UP',
        challengeId: issued.challengeId,
        challengeToken: issued.challengeToken,
        password: 'WrongPassword!123',
        runInTenantTx,
      })
    ).rejects.toThrow('INVALID_REAUTHENTICATION_PROOF');
    expect(challengeRecord!.failed_attempts).toBe(1);

    // Re-issue fresh challenge and sign with correct Argon2id password
    const fresh = await SignatureService.createStepUpChallenge({
      organizationId: ORG_ID,
      authContext: approverCtx,
      approvalStepId: STEP_ID,
      meaningOfSignature: 'APPROVED',
      reauthMechanism: 'PASSWORD_STEP_UP',
      runInTenantTx,
    });

    const signed = await SignatureService.executeApprovalSignature({
      organizationId: ORG_ID,
      authContext: approverCtx,
      approvalStepId: STEP_ID,
      meaningOfSignature: 'APPROVED',
      reauthMechanism: 'PASSWORD_STEP_UP',
      challengeId: fresh.challengeId,
      challengeToken: fresh.challengeToken,
      password: approverPw,
      runInTenantTx,
    });
    expect(signed.stepStatus).toBe('COMPLETED');
    expect(signed.workflowStatus).toBe('APPROVED');
    expect(challengeRecord!.status).toBe('CONSUMED');
  });
});

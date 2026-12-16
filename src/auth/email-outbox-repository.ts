import crypto from 'crypto';
import { Pool, PoolClient } from 'pg';
import { dbPool, withTenantTransaction } from '../middleware/tenant-context';
import { TenantTransactionRunner } from './auth-context-service';
import { OutboxTemplateType } from './outbox-crypto';
import { isValidUuid } from './security-utils';
import { AuthServiceError } from './types';

export type OutboxStatus = 'PENDING' | 'PROCESSING' | 'SENT' | 'FAILED';

export interface EmailOutboxRecord {
  id: string;
  organizationId: string;
  userId: string;
  templateType: OutboxTemplateType;
  recipientEmail: string;
  encryptedPayload: string;
  idempotencyKey: string;
  status: OutboxStatus;
  attemptCount: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  processingStartedAt: Date | null;
  providerMessageId: string | null;
  lastError: string | null;
  sentAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EnqueueOutboxInput {
  id?: string;
  organizationId: string;
  userId: string;
  templateType: OutboxTemplateType;
  recipientEmail: string;
  encryptedPayload: string;
  idempotencyKey: string;
  maxAttempts: number;
}

export interface EnqueueOutboxResult {
  inserted: boolean;
  record: EmailOutboxRecord;
}

interface RawOutboxRow {
  id: string;
  organization_id: string;
  user_id: string;
  template_type: OutboxTemplateType;
  recipient_email: string;
  encrypted_payload: string;
  idempotency_key: string;
  status: OutboxStatus;
  attempt_count: number;
  max_attempts: number;
  next_attempt_at: Date;
  processing_started_at: Date | null;
  provider_message_id: string | null;
  last_error: string | null;
  sent_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function mapOutboxRow(row: RawOutboxRow): EmailOutboxRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    userId: row.user_id,
    templateType: row.template_type,
    recipientEmail: row.recipient_email,
    encryptedPayload: row.encrypted_payload,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    nextAttemptAt: new Date(row.next_attempt_at),
    processingStartedAt: row.processing_started_at ? new Date(row.processing_started_at) : null,
    providerMessageId: row.provider_message_id,
    lastError: row.last_error,
    sentAt: row.sent_at ? new Date(row.sent_at) : null,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

/**
 * Tenant-isolated PostgreSQL repository for email_outbox.
 * Every enqueue, claim, status transition, and retention purge executes inside
 * withTenantTransaction() under FORCE ROW LEVEL SECURITY as audittrail_app.
 */
export class EmailOutboxRepository {
  private readonly pool: Pool;
  private readonly runInTenantTx: TenantTransactionRunner;

  constructor(pool: Pool = dbPool, runInTenantTx: TenantTransactionRunner = withTenantTransaction) {
    this.pool = pool;
    this.runInTenantTx = runInTenantTx;
  }

  /**
   * Enqueues an encrypted email job inside the caller's active tenant transaction.
   * Uses (organization_id, idempotency_key) uniqueness for idempotent retries.
   */
  public async enqueueInTransaction(
    client: PoolClient,
    input: EnqueueOutboxInput
  ): Promise<EnqueueOutboxResult> {
    if (!isValidUuid(input.organizationId) || !isValidUuid(input.userId)) {
      throw new AuthServiceError('INVALID_AUTH_CONTEXT', 'Outbox enqueue requires valid UUIDs', 400);
    }
    if (!input.encryptedPayload || !input.idempotencyKey) {
      throw new AuthServiceError('OUTBOX_ENCRYPTION_FAILED', 'Outbox payload and key required', 500);
    }

    const id = input.id ?? crypto.randomUUID();
    const insertRes = await client.query<RawOutboxRow>(
      `INSERT INTO email_outbox (
         id, organization_id, user_id, template_type, recipient_email,
         encrypted_payload, idempotency_key, max_attempts
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (organization_id, idempotency_key) DO NOTHING
       RETURNING *;`,
      [
        id,
        input.organizationId,
        input.userId,
        input.templateType,
        input.recipientEmail,
        input.encryptedPayload,
        input.idempotencyKey,
        input.maxAttempts,
      ]
    );

    if (insertRes.rows.length > 0) {
      return {
        inserted: true,
        record: mapOutboxRow(insertRes.rows[0]),
      };
    }

    const existingRes = await client.query<RawOutboxRow>(
      `SELECT *
       FROM email_outbox
       WHERE organization_id = $1 AND idempotency_key = $2
       LIMIT 1;`,
      [input.organizationId, input.idempotencyKey]
    );

    if (existingRes.rows.length === 0) {
      throw new AuthServiceError(
        'OUTBOX_ENCRYPTION_FAILED',
        'Idempotent outbox record conflict could not be resolved',
        500
      );
    }

    return {
      inserted: false,
      record: mapOutboxRow(existingRes.rows[0]),
    };
  }

  /**
   * Calls routing-only SECURITY DEFINER fn_email_outbox_list_due_tenants(), returning
   * strictly distinct active organization UUIDs (never payloads or emails).
   */
  public async listDueTenantIds(
    limit: number = 25,
    staleAfterSeconds: number = 120
  ): Promise<string[]> {
    const res = await this.pool.query<{ organization_id: string }>(
      `SELECT organization_id FROM fn_email_outbox_list_due_tenants($1, $2);`,
      [limit, staleAfterSeconds]
    );
    return res.rows.map((r) => r.organization_id);
  }

  /**
   * Atomically claims due PENDING or stale recoverable PROCESSING rows strictly inside
   * withTenantTransaction(organizationId) using FOR UPDATE SKIP LOCKED under FORCE RLS.
   */
  public async claimTenantDueJobs(
    organizationId: string,
    batchSize: number,
    staleAfterSeconds: number
  ): Promise<EmailOutboxRecord[]> {
    if (!isValidUuid(organizationId)) {
      throw new AuthServiceError('INVALID_AUTH_CONTEXT', 'Invalid organizationId for outbox claim', 400);
    }

    return this.runInTenantTx(organizationId, async (client) => {
      // Transition stale PROCESSING rows whose attempts are exhausted to terminal FAILED
      await client.query(
        `UPDATE email_outbox
         SET status = 'FAILED',
             last_error = COALESCE(last_error, 'STALE_PROCESSING_MAX_ATTEMPTS_EXCEEDED'),
             processing_started_at = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1
           AND status = 'PROCESSING'
           AND processing_started_at <= CURRENT_TIMESTAMP - make_interval(secs => $2)
           AND attempt_count >= max_attempts;`,
        [organizationId, staleAfterSeconds]
      );

      const claimedRes = await client.query<RawOutboxRow>(
        `WITH claimable AS (
           SELECT id
           FROM email_outbox
           WHERE organization_id = $1
             AND (
               (status = 'PENDING' AND next_attempt_at <= CURRENT_TIMESTAMP)
               OR (
                 status = 'PROCESSING'
                 AND processing_started_at <= CURRENT_TIMESTAMP - make_interval(secs => $3)
               )
             )
             AND attempt_count < max_attempts
           ORDER BY next_attempt_at ASC, created_at ASC
           FOR UPDATE SKIP LOCKED
           LIMIT $2
         )
         UPDATE email_outbox target
         SET status = 'PROCESSING',
             attempt_count = target.attempt_count + 1,
             processing_started_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         FROM claimable
         WHERE target.organization_id = $1 AND target.id = claimable.id
         RETURNING target.*;`,
        [organizationId, batchSize, staleAfterSeconds]
      );

      return claimedRes.rows.map(mapOutboxRow);
    });
  }

  public async markSent(
    organizationId: string,
    outboxId: string,
    providerMessageId: string
  ): Promise<void> {
    await this.runInTenantTx(organizationId, async (client) => {
      await client.query(
        `UPDATE email_outbox
         SET status = 'SENT',
             sent_at = CURRENT_TIMESTAMP,
             processing_started_at = NULL,
             provider_message_id = $3,
             last_error = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1 AND id = $2;`,
        [organizationId, outboxId, providerMessageId.slice(0, 255)]
      );
    });
  }

  public async markRetryPending(
    organizationId: string,
    outboxId: string,
    nextAttemptAt: Date,
    sanitizedError: string
  ): Promise<void> {
    await this.runInTenantTx(organizationId, async (client) => {
      await client.query(
        `UPDATE email_outbox
         SET status = 'PENDING',
             next_attempt_at = $3,
             processing_started_at = NULL,
             last_error = $4,
             updated_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1 AND id = $2;`,
        [organizationId, outboxId, nextAttemptAt, sanitizedError.slice(0, 500)]
      );
    });
  }

  public async markFailed(
    organizationId: string,
    outboxId: string,
    sanitizedError: string
  ): Promise<void> {
    await this.runInTenantTx(organizationId, async (client) => {
      await client.query(
        `UPDATE email_outbox
         SET status = 'FAILED',
             processing_started_at = NULL,
             last_error = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1 AND id = $2;`,
        [organizationId, outboxId, sanitizedError.slice(0, 500)]
      );
    });
  }

  /**
   * Purges only terminal SENT and FAILED rows beyond retention bounds within tenant RLS.
   */
  public async purgeExpiredInTenant(
    organizationId: string,
    sentRetentionDays: number = 30,
    failedRetentionDays: number = 90
  ): Promise<number> {
    return this.runInTenantTx(organizationId, async (client) => {
      const res = await client.query<{ id: string }>(
        `DELETE FROM email_outbox
         WHERE organization_id = $1
           AND (
             (status = 'SENT' AND COALESCE(sent_at, updated_at) < CURRENT_TIMESTAMP - make_interval(days => $2))
             OR (status = 'FAILED' AND updated_at < CURRENT_TIMESTAMP - make_interval(days => $3))
           )
         RETURNING id;`,
        [organizationId, sentRetentionDays, failedRetentionDays]
      );
      return res.rows.length;
    });
  }
}

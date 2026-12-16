import { PoolClient } from 'pg';
import { AuthOutboxConfig } from './auth-config';
import { EmailDeliveryError, EmailProvider } from './email-provider';
import { EmailOutboxRecord, EmailOutboxRepository } from './email-outbox-repository';
import {
  OutboxCrypto,
  OutboxEmailPayload,
  OutboxTemplateType,
} from './outbox-crypto';
import { SecurityLogger, logSecurityEvent } from './security-utils';
import { AuthServiceError } from './types';

export interface EmailOutboxEnqueueRequest {
  organizationId: string;
  userId: string;
  templateType: OutboxTemplateType;
  recipientEmail: string;
  payload: OutboxEmailPayload;
  idempotencyKey: string;
  maxAttempts?: number;
}

export interface EmailOutboxDispatchMetrics {
  tenantsPolled: number;
  claimedCount: number;
  sentCount: number;
  retriedCount: number;
  failedCount: number;
  ambiguousTimeoutCount: number;
}

export interface EmailOutboxServiceOptions {
  repository: EmailOutboxRepository;
  crypto: OutboxCrypto;
  emailProvider: EmailProvider;
  outboxConfig: Pick<
    AuthOutboxConfig,
    | 'pollIntervalMs'
    | 'batchSize'
    | 'maxConcurrency'
    | 'maxAttempts'
    | 'staleAfterSeconds'
    | 'baseBackoffMs'
    | 'maxBackoffMs'
  >;
  logger?: SecurityLogger;
  randomFn?: () => number;
}

/**
 * Sanitizes delivery/decryption failures into safe machine strings before persistence or logging.
 * Never includes tokens, URLs, recipient addresses, or encryption keys.
 */
function sanitizeOutboxError(err: unknown): string {
  if (err instanceof EmailDeliveryError) {
    const statusPart = err.httpStatus ? `HTTP_${err.httpStatus}` : 'DELIVERY_ERR';
    const ambigPart = err.ambiguousOutcome ? '_AMBIGUOUS_TIMEOUT' : '';
    return `EMAIL_PROVIDER_${statusPart}${ambigPart}`;
  }
  if (err instanceof AuthServiceError) {
    return `${err.code}`;
  }
  if (err instanceof Error) {
    return `OUTBOX_ERROR_${err.name || 'UNKNOWN'}`.slice(0, 120);
  }
  return 'OUTBOX_ERROR_UNKNOWN';
}

export function computeRetryDelayMs(
  attemptCount: number,
  baseBackoffMs: number,
  maxBackoffMs: number,
  randomValue: number = Math.random(),
  providerRetryAfterMs?: number
): number {
  const safeAttempt = Math.max(1, attemptCount);
  const exponential = Math.min(maxBackoffMs, baseBackoffMs * Math.pow(2, safeAttempt - 1));
  const clampedRand = Math.max(0, Math.min(1, randomValue));
  // Equal-jitter factor [0.75, 1.25] bounded strictly by maxBackoffMs
  const jitterFactor = 0.75 + clampedRand * 0.5;
  const jittered = Math.min(maxBackoffMs, Math.round(exponential * jitterFactor));
  if (providerRetryAfterMs !== undefined && providerRetryAfterMs > jittered) {
    return Math.min(maxBackoffMs, providerRetryAfterMs);
  }
  return Math.max(100, jittered);
}

/**
 * Durable asynchronous transactional email outbox worker & enqueue facade.
 *
 * Guarantees at-least-once delivery attempts with provider idempotency keys rather than
 * claiming impossible exactly-once guarantees over network boundaries. If a provider call
 * times out after the upstream service accepted the request, the job is marked retryable
 * using the exact same idempotency key so providers like Resend can deduplicate replays.
 */
export class EmailOutboxService {
  private readonly repository: EmailOutboxRepository;
  private readonly crypto: OutboxCrypto;
  private readonly emailProvider: EmailProvider;
  private readonly outboxConfig: EmailOutboxServiceOptions['outboxConfig'];
  private readonly logger?: SecurityLogger;
  private readonly randomFn: () => number;

  private pollTimer: NodeJS.Timeout | null = null;
  private kickTimers = new Set<NodeJS.Timeout>();
  private running = false;
  private activeDrainPromises = new Set<Promise<unknown>>();

  constructor(options: EmailOutboxServiceOptions) {
    this.repository = options.repository;
    this.crypto = options.crypto;
    this.emailProvider = options.emailProvider;
    this.outboxConfig = options.outboxConfig;
    this.logger = options.logger;
    this.randomFn = options.randomFn ?? Math.random;
  }

  /**
   * Encrypts payload with tenant/user/template/idempotency AAD and inserts outbox record
   * inside the caller's existing tenant transaction before COMMIT.
   */
  public async enqueueInTransaction(
    client: PoolClient,
    request: EmailOutboxEnqueueRequest
  ) {
    const encryptedPayload = this.crypto.encrypt(request.payload, {
      organizationId: request.organizationId,
      userId: request.userId,
      templateType: request.templateType,
      idempotencyKey: request.idempotencyKey,
      recipientEmail: request.recipientEmail,
    });

    return this.repository.enqueueInTransaction(client, {
      organizationId: request.organizationId,
      userId: request.userId,
      templateType: request.templateType,
      recipientEmail: request.recipientEmail,
      encryptedPayload,
      idempotencyKey: request.idempotencyKey,
      maxAttempts: request.maxAttempts ?? this.outboxConfig.maxAttempts,
    });
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNextPoll();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.kickTimers) {
      clearTimeout(timer);
    }
    this.kickTimers.clear();

    while (this.activeDrainPromises.size > 0) {
      await Promise.allSettled([...this.activeDrainPromises]);
    }
  }

  /**
   * Triggers a non-blocking immediate dispatch check after transaction commit.
   * All scheduled timers are tracked and cleared cleanly on stop() so Jest never leaks handles.
   */
  public kick(organizationId?: string): void {
    if (!this.running) {
      return;
    }
    const timer = setTimeout(() => {
      this.kickTimers.delete(timer);
      if (!this.running) {
        return;
      }
      const work = organizationId
        ? this.processTenantJobs(organizationId).then(() => undefined)
        : this.processDueJobs().then(() => undefined);
      this.trackDrain(work);
    }, 0);
    this.kickTimers.add(timer);
  }

  private scheduleNextPoll(): void {
    if (!this.running) {
      return;
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (!this.running) {
        return;
      }
      const work = this.processDueJobs()
        .catch((err) => {
          if (this.logger) {
            logSecurityEvent(this.logger, {
              eventType: 'EMAIL_OUTBOX_POLL_ERROR',
              outcome: 'FAILURE',
              reason: sanitizeOutboxError(err),
            });
          }
        })
        .finally(() => {
          this.scheduleNextPoll();
        });
      this.trackDrain(work);
    }, this.outboxConfig.pollIntervalMs);
  }

  private trackDrain(promise: Promise<unknown>): void {
    const wrapped: Promise<unknown> = promise.finally(() => {
      this.activeDrainPromises.delete(wrapped);
    });
    this.activeDrainPromises.add(wrapped);
  }

  /**
   * Polls active due tenants via routing-only lookup, then claims and processes each tenant's
   * jobs strictly inside tenant-isolated RLS transactions.
   */
  public async processDueJobs(): Promise<EmailOutboxDispatchMetrics> {
    const metrics: EmailOutboxDispatchMetrics = {
      tenantsPolled: 0,
      claimedCount: 0,
      sentCount: 0,
      retriedCount: 0,
      failedCount: 0,
      ambiguousTimeoutCount: 0,
    };

    const tenantIds = await this.repository.listDueTenantIds(
      25,
      this.outboxConfig.staleAfterSeconds
    );
    metrics.tenantsPolled = tenantIds.length;

    for (const orgId of tenantIds) {
      const sub = await this.processTenantJobs(orgId);
      metrics.claimedCount += sub.claimedCount;
      metrics.sentCount += sub.sentCount;
      metrics.retriedCount += sub.retriedCount;
      metrics.failedCount += sub.failedCount;
      metrics.ambiguousTimeoutCount += sub.ambiguousTimeoutCount;
    }

    return metrics;
  }

  public async processTenantJobs(
    organizationId: string
  ): Promise<Omit<EmailOutboxDispatchMetrics, 'tenantsPolled'>> {
    const claimed = await this.repository.claimTenantDueJobs(
      organizationId,
      this.outboxConfig.batchSize,
      this.outboxConfig.staleAfterSeconds
    );

    const summary = {
      claimedCount: claimed.length,
      sentCount: 0,
      retriedCount: 0,
      failedCount: 0,
      ambiguousTimeoutCount: 0,
    };

    if (claimed.length === 0) {
      return summary;
    }

    const concurrency = Math.max(1, Math.min(this.outboxConfig.maxConcurrency, claimed.length));
    let cursor = 0;

    const runWorker = async () => {
      while (cursor < claimed.length) {
        const idx = cursor++;
        const record = claimed[idx];
        const outcome = await this.dispatchSingleRecord(record);
        if (outcome === 'SENT') summary.sentCount += 1;
        else if (outcome === 'RETRIED') summary.retriedCount += 1;
        else if (outcome === 'AMBIGUOUS_RETRIED') {
          summary.retriedCount += 1;
          summary.ambiguousTimeoutCount += 1;
        } else if (outcome === 'FAILED') summary.failedCount += 1;
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
    return summary;
  }

  private async dispatchSingleRecord(
    record: EmailOutboxRecord
  ): Promise<'SENT' | 'RETRIED' | 'AMBIGUOUS_RETRIED' | 'FAILED'> {
    let payload: OutboxEmailPayload;
    try {
      payload = this.crypto.decrypt(record.encryptedPayload, {
        organizationId: record.organizationId,
        userId: record.userId,
        templateType: record.templateType,
        idempotencyKey: record.idempotencyKey,
        recipientEmail: record.recipientEmail,
      });
    } catch (err) {
      const sanitized = sanitizeOutboxError(err);
      await this.repository.markFailed(record.organizationId, record.id, sanitized);
      if (this.logger) {
        logSecurityEvent(this.logger, {
          eventType: 'EMAIL_OUTBOX_DECRYPT_FAILED',
          outcome: 'FAILURE',
          organizationId: record.organizationId,
          actorId: record.userId,
          reason: sanitized,
          metadata: { outboxId: record.id, templateType: record.templateType },
        });
      }
      return 'FAILED';
    }

    try {
      const result = await this.sendByTemplate(record, payload);
      await this.repository.markSent(record.organizationId, record.id, result.messageId);
      if (this.logger) {
        logSecurityEvent(this.logger, {
          eventType: 'EMAIL_OUTBOX_SENT',
          outcome: 'SUCCESS',
          organizationId: record.organizationId,
          actorId: record.userId,
          correlationId: payload.correlationId,
          metadata: {
            outboxId: record.id,
            templateType: record.templateType,
            provider: result.provider,
            attemptCount: record.attemptCount,
          },
        });
      }
      return 'SENT';
    } catch (err) {
      const sanitized = sanitizeOutboxError(err);
      const isDeliveryErr = err instanceof EmailDeliveryError;
      const retryable = isDeliveryErr ? err.retryable : false;
      const ambiguous = isDeliveryErr ? err.ambiguousOutcome : false;
      const retryAfterMs = isDeliveryErr ? err.retryAfterMs : undefined;

      if (!retryable || record.attemptCount >= record.maxAttempts) {
        await this.repository.markFailed(record.organizationId, record.id, sanitized);
        if (this.logger) {
          logSecurityEvent(this.logger, {
            eventType: 'EMAIL_OUTBOX_FAILED_TERMINAL',
            outcome: 'FAILURE',
            organizationId: record.organizationId,
            actorId: record.userId,
            correlationId: payload.correlationId,
            reason: sanitized,
            metadata: {
              outboxId: record.id,
              templateType: record.templateType,
              attemptCount: record.attemptCount,
              ambiguousOutcome: ambiguous,
            },
          });
        }
        return 'FAILED';
      }

      const delayMs = computeRetryDelayMs(
        record.attemptCount,
        this.outboxConfig.baseBackoffMs,
        this.outboxConfig.maxBackoffMs,
        this.randomFn(),
        retryAfterMs
      );
      const nextAttemptAt = new Date(Date.now() + delayMs);
      await this.repository.markRetryPending(
        record.organizationId,
        record.id,
        nextAttemptAt,
        sanitized
      );

      if (this.logger) {
        logSecurityEvent(this.logger, {
          eventType: ambiguous
            ? 'EMAIL_OUTBOX_RETRY_AMBIGUOUS_TIMEOUT'
            : 'EMAIL_OUTBOX_RETRY_SCHEDULED',
          outcome: 'FAILURE',
          organizationId: record.organizationId,
          actorId: record.userId,
          correlationId: payload.correlationId,
          reason: sanitized,
          metadata: {
            outboxId: record.id,
            templateType: record.templateType,
            attemptCount: record.attemptCount,
            nextRetryDelayMs: delayMs,
          },
        });
      }

      return ambiguous ? 'AMBIGUOUS_RETRIED' : 'RETRIED';
    }
  }

  private async sendByTemplate(record: EmailOutboxRecord, payload: OutboxEmailPayload) {
    switch (record.templateType) {
      case 'EMAIL_VERIFY':
      case 'RESEND_EMAIL_VERIFY':
        return this.emailProvider.sendVerificationEmail({
          to: record.recipientEmail,
          recipientName: payload.recipientName,
          verificationUrl: payload.actionUrl || '',
          expiresInMinutes: payload.expiresInMinutes ?? 60,
          correlationId: payload.correlationId,
          idempotencyKey: record.idempotencyKey,
        });
      case 'PASSWORD_RESET':
        return this.emailProvider.sendPasswordResetEmail({
          to: record.recipientEmail,
          recipientName: payload.recipientName,
          resetUrl: payload.actionUrl || '',
          expiresInMinutes: payload.expiresInMinutes ?? 15,
          correlationId: payload.correlationId,
          idempotencyKey: record.idempotencyKey,
        });
      case 'PASSWORD_RESET_NOTIFICATION':
        return this.emailProvider.sendPasswordResetNotificationEmail({
          to: record.recipientEmail,
          recipientName: payload.recipientName,
          occurredAt: payload.occurredAt || new Date().toISOString(),
          correlationId: payload.correlationId,
          idempotencyKey: record.idempotencyKey,
        });
      default:
        throw new AuthServiceError('EMAIL_DELIVERY_FAILED', 'Unsupported outbox template type', 500);
    }
  }
}

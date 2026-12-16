import crypto from 'crypto';
import { AuthEmailConfig } from './auth-config';
import { AuthServiceError } from './types';

export interface VerificationEmailMessage {
  to: string;
  recipientName?: string;
  verificationUrl: string;
  expiresInMinutes: number;
  correlationId?: string;
  idempotencyKey?: string;
}

export interface PasswordResetEmailMessage {
  to: string;
  recipientName?: string;
  resetUrl: string;
  expiresInMinutes: number;
  correlationId?: string;
  idempotencyKey?: string;
}

export interface PasswordResetNotificationMessage {
  to: string;
  recipientName?: string;
  occurredAt: string;
  correlationId?: string;
  idempotencyKey?: string;
}

export interface EmailSendResult {
  provider: 'mock' | 'resend';
  messageId: string;
  acceptedAt: string;
}

export interface EmailDeliveryErrorOptions {
  retryable: boolean;
  ambiguousOutcome?: boolean;
  httpStatus?: number;
  retryAfterMs?: number;
}

export class EmailDeliveryError extends AuthServiceError {
  public readonly retryable: boolean;
  public readonly ambiguousOutcome: boolean;
  public readonly httpStatus?: number;
  public readonly retryAfterMs?: number;

  constructor(message: string, statusCode: number, opts: EmailDeliveryErrorOptions) {
    super('EMAIL_DELIVERY_FAILED', message, statusCode);
    this.name = 'EmailDeliveryError';
    this.retryable = opts.retryable;
    this.ambiguousOutcome = opts.ambiguousOutcome ?? false;
    this.httpStatus = opts.httpStatus;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface EmailProvider {
  readonly providerName: 'mock' | 'resend';
  sendVerificationEmail(message: VerificationEmailMessage): Promise<EmailSendResult>;
  sendPasswordResetEmail(message: PasswordResetEmailMessage): Promise<EmailSendResult>;
  sendPasswordResetNotificationEmail(
    message: PasswordResetNotificationMessage
  ): Promise<EmailSendResult>;
}

export type MockEmailType = 'EMAIL_VERIFY' | 'PASSWORD_RESET' | 'PASSWORD_RESET_NOTIFICATION';

export interface MockRecordedEmail {
  type: MockEmailType;
  to: string;
  recipientName?: string;
  actionUrl?: string;
  expiresInMinutes?: number;
  occurredAt?: string;
  correlationId?: string;
  idempotencyKey?: string;
  messageId: string;
  acceptedAt: string;
}

export type MockSimulatedOutcome =
  | 'success'
  | 'transient_failure'
  | 'permanent_failure'
  | 'ambiguous_timeout'
  | 'rate_limited';

/**
 * In-memory EmailProvider for local development and automated Jest suites.
 * Supports deterministic simulation of transient failures, rate limits, permanent rejections,
 * and ambiguous timeouts without transmitting network emails or logging raw tokens.
 */
export class MockEmailProvider implements EmailProvider {
  public readonly providerName = 'mock' as const;
  private readonly outbox: MockRecordedEmail[] = [];
  private readonly idempotencyCache = new Map<string, EmailSendResult>();
  private readonly simulatedQueue: MockSimulatedOutcome[] = [];
  private readonly maxOutboxSize: number;

  constructor(maxOutboxSize: number = 200) {
    this.maxOutboxSize = maxOutboxSize;
  }

  public enqueueSimulatedOutcomes(...outcomes: MockSimulatedOutcome[]): void {
    this.simulatedQueue.push(...outcomes);
  }

  public async sendVerificationEmail(message: VerificationEmailMessage): Promise<EmailSendResult> {
    if (!message.to || !message.verificationUrl) {
      throw new EmailDeliveryError('Email recipient and action URL are required', 400, {
        retryable: false,
      });
    }
    return this.recordMessage('EMAIL_VERIFY', {
      to: message.to,
      recipientName: message.recipientName,
      actionUrl: message.verificationUrl,
      expiresInMinutes: message.expiresInMinutes,
      correlationId: message.correlationId,
      idempotencyKey: message.idempotencyKey,
    });
  }

  public async sendPasswordResetEmail(message: PasswordResetEmailMessage): Promise<EmailSendResult> {
    if (!message.to || !message.resetUrl) {
      throw new EmailDeliveryError('Email recipient and action URL are required', 400, {
        retryable: false,
      });
    }
    return this.recordMessage('PASSWORD_RESET', {
      to: message.to,
      recipientName: message.recipientName,
      actionUrl: message.resetUrl,
      expiresInMinutes: message.expiresInMinutes,
      correlationId: message.correlationId,
      idempotencyKey: message.idempotencyKey,
    });
  }

  public async sendPasswordResetNotificationEmail(
    message: PasswordResetNotificationMessage
  ): Promise<EmailSendResult> {
    if (!message.to) {
      throw new EmailDeliveryError('Email recipient is required', 400, { retryable: false });
    }
    return this.recordMessage('PASSWORD_RESET_NOTIFICATION', {
      to: message.to,
      recipientName: message.recipientName,
      occurredAt: message.occurredAt,
      correlationId: message.correlationId,
      idempotencyKey: message.idempotencyKey,
    });
  }

  public getSentMessages(): readonly MockRecordedEmail[] {
    return [...this.outbox];
  }

  public clear(): void {
    this.outbox.length = 0;
    this.idempotencyCache.clear();
    this.simulatedQueue.length = 0;
  }

  private recordMessage(
    type: MockEmailType,
    payload: Omit<MockRecordedEmail, 'type' | 'messageId' | 'acceptedAt'>
  ): EmailSendResult {
    const nextSimulation = this.simulatedQueue.shift() ?? 'success';

    if (nextSimulation === 'transient_failure') {
      throw new EmailDeliveryError('Simulated upstream 503 transient failure', 503, {
        retryable: true,
        httpStatus: 503,
      });
    }
    if (nextSimulation === 'rate_limited') {
      throw new EmailDeliveryError('Simulated provider 429 rate limit', 429, {
        retryable: true,
        httpStatus: 429,
        retryAfterMs: 1000,
      });
    }
    if (nextSimulation === 'permanent_failure') {
      throw new EmailDeliveryError('Simulated provider 422 permanent rejection', 422, {
        retryable: false,
        httpStatus: 422,
      });
    }
    if (nextSimulation === 'ambiguous_timeout') {
      // Simulate provider actually accepting message right before client read timed out
      const acceptedMessageId = `mock-ambig-${crypto.randomUUID()}`;
      const acceptedAt = new Date().toISOString();
      if (payload.idempotencyKey) {
        this.idempotencyCache.set(payload.idempotencyKey, {
          provider: 'mock',
          messageId: acceptedMessageId,
          acceptedAt,
        });
      }
      throw new EmailDeliveryError('Simulated provider request timeout (outcome ambiguous)', 504, {
        retryable: true,
        ambiguousOutcome: true,
        httpStatus: 504,
      });
    }

    if (payload.idempotencyKey && this.idempotencyCache.has(payload.idempotencyKey)) {
      const existing = this.idempotencyCache.get(payload.idempotencyKey)!;
      if (this.outbox.length >= this.maxOutboxSize) {
        this.outbox.shift();
      }
      this.outbox.push({
        type,
        ...payload,
        messageId: existing.messageId,
        acceptedAt: existing.acceptedAt,
      });
      return existing;
    }

    const messageId = `mock-${crypto.randomUUID()}`;
    const acceptedAt = new Date().toISOString();
    const result: EmailSendResult = {
      provider: 'mock',
      messageId,
      acceptedAt,
    };

    if (payload.idempotencyKey) {
      this.idempotencyCache.set(payload.idempotencyKey, result);
    }

    if (this.outbox.length >= this.maxOutboxSize) {
      this.outbox.shift();
    }
    this.outbox.push({
      type,
      ...payload,
      messageId,
      acceptedAt,
    });

    return result;
  }
}

export interface ResendEmailProviderOptions {
  apiKey?: string;
  fromAddress: string;
  apiBaseUrl?: string;
  requestTimeoutMs?: number;
}

/**
 * Production transactional email adapter for Resend REST API.
 * Uses Idempotency-Key headers, request timeouts, rate-limit Retry-After parsing,
 * and transient vs permanent failure classification.
 */
export class ResendEmailProvider implements EmailProvider {
  public readonly providerName = 'resend' as const;
  private readonly apiKey?: string;
  private readonly fromAddress: string;
  private readonly apiBaseUrl: string;
  private readonly requestTimeoutMs: number;

  constructor(options: ResendEmailProviderOptions) {
    this.apiKey = options.apiKey;
    this.fromAddress = options.fromAddress;
    this.apiBaseUrl = options.apiBaseUrl || 'https://api.resend.com';
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10000;
  }

  public async sendVerificationEmail(message: VerificationEmailMessage): Promise<EmailSendResult> {
    return this.dispatch({
      to: message.to,
      subject: 'Verify your AuditTrail AI account',
      text: `Verify your email address using this single-use link (expires in ${message.expiresInMinutes} minutes): ${message.verificationUrl}`,
      idempotencyKey: message.idempotencyKey,
    });
  }

  public async sendPasswordResetEmail(message: PasswordResetEmailMessage): Promise<EmailSendResult> {
    return this.dispatch({
      to: message.to,
      subject: 'Reset your AuditTrail AI password',
      text: `Reset your password using this single-use link (expires in ${message.expiresInMinutes} minutes): ${message.resetUrl}`,
      idempotencyKey: message.idempotencyKey,
    });
  }

  public async sendPasswordResetNotificationEmail(
    message: PasswordResetNotificationMessage
  ): Promise<EmailSendResult> {
    return this.dispatch({
      to: message.to,
      subject: 'Your AuditTrail AI password was updated',
      text: `Your AuditTrail AI password was changed at ${message.occurredAt}. If you did not perform this change, contact your administrator immediately.`,
      idempotencyKey: message.idempotencyKey,
    });
  }

  private async dispatch(payload: {
    to: string;
    subject: string;
    text: string;
    idempotencyKey?: string;
  }): Promise<EmailSendResult> {
    if (!this.apiKey || this.apiKey.trim() === '' || this.apiKey === 'your-resend-api-key') {
      throw new EmailDeliveryError(
        'Resend email provider requires a valid RESEND_API_KEY configuration',
        500,
        { retryable: false }
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
    if (payload.idempotencyKey) {
      headers['Idempotency-Key'] = payload.idempotencyKey;
    }

    let response: Response;
    try {
      response = await fetch(`${this.apiBaseUrl}/emails`, {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
        body: JSON.stringify({
          from: this.fromAddress,
          to: [payload.to],
          subject: payload.subject,
          text: payload.text,
        }),
      });
    } catch (err) {
      const errName = (err as Error)?.name || '';
      const isTimeout = errName === 'TimeoutError' || errName === 'AbortError';
      throw new EmailDeliveryError(
        isTimeout
          ? 'Email provider request timed out; delivery outcome is ambiguous'
          : 'Email provider network communication failed',
        isTimeout ? 504 : 502,
        {
          retryable: true,
          ambiguousOutcome: isTimeout,
        }
      );
    }

    if (!response.ok) {
      const status = response.status;
      const retryAfterRaw = response.headers.get('retry-after');
      let retryAfterMs: number | undefined;
      if (retryAfterRaw) {
        const parsedRetrySec = Number(retryAfterRaw);
        if (Number.isFinite(parsedRetrySec) && parsedRetrySec > 0) {
          retryAfterMs = parsedRetrySec * 1000;
        } else {
          const parsedDateMs = Date.parse(retryAfterRaw);
          if (Number.isFinite(parsedDateMs)) {
            const deltaMs = parsedDateMs - Date.now();
            if (deltaMs > 0) {
              retryAfterMs = deltaMs;
            }
          }
        }
      }

      const retryable = status === 408 || status === 429 || status >= 500;
      throw new EmailDeliveryError(
        `Email provider rejected delivery request with status ${status}`,
        retryable ? 503 : 422,
        {
          retryable,
          httpStatus: status,
          retryAfterMs,
        }
      );
    }

    const data = (await response.json()) as { id?: string };
    return {
      provider: 'resend',
      messageId: data.id || `resend-${crypto.randomUUID()}`,
      acceptedAt: new Date().toISOString(),
    };
  }
}

export function createEmailProvider(emailConfig: AuthEmailConfig): EmailProvider {
  if (emailConfig.provider === 'resend') {
    return new ResendEmailProvider({
      apiKey: emailConfig.resendApiKey,
      fromAddress: emailConfig.fromAddress,
      requestTimeoutMs: emailConfig.requestTimeoutMs,
    });
  }
  return new MockEmailProvider();
}

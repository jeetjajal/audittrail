import crypto from 'crypto';
import { AuthEmailConfig } from './auth-config';
import { AuthServiceError } from './types';

export interface VerificationEmailMessage {
  to: string;
  recipientName?: string;
  verificationUrl: string;
  expiresInMinutes: number;
  correlationId?: string;
}

export interface PasswordResetEmailMessage {
  to: string;
  recipientName?: string;
  resetUrl: string;
  expiresInMinutes: number;
  correlationId?: string;
}

export interface EmailSendResult {
  provider: 'mock' | 'resend';
  messageId: string;
  acceptedAt: string;
}

export interface EmailProvider {
  readonly providerName: 'mock' | 'resend';
  sendVerificationEmail(message: VerificationEmailMessage): Promise<EmailSendResult>;
  sendPasswordResetEmail(message: PasswordResetEmailMessage): Promise<EmailSendResult>;
}

export interface MockRecordedEmail {
  type: 'EMAIL_VERIFY' | 'PASSWORD_RESET';
  to: string;
  recipientName?: string;
  actionUrl: string;
  expiresInMinutes: number;
  correlationId?: string;
  messageId: string;
  acceptedAt: string;
}

/**
 * In-memory EmailProvider for local development and automated Jest suites.
 * Does not transmit network emails or print action URLs/tokens to logs.
 */
export class MockEmailProvider implements EmailProvider {
  public readonly providerName = 'mock' as const;
  private readonly outbox: MockRecordedEmail[] = [];
  private readonly maxOutboxSize: number;

  constructor(maxOutboxSize: number = 100) {
    this.maxOutboxSize = maxOutboxSize;
  }

  public async sendVerificationEmail(message: VerificationEmailMessage): Promise<EmailSendResult> {
    return this.recordMessage('EMAIL_VERIFY', {
      to: message.to,
      recipientName: message.recipientName,
      actionUrl: message.verificationUrl,
      expiresInMinutes: message.expiresInMinutes,
      correlationId: message.correlationId,
    });
  }

  public async sendPasswordResetEmail(message: PasswordResetEmailMessage): Promise<EmailSendResult> {
    return this.recordMessage('PASSWORD_RESET', {
      to: message.to,
      recipientName: message.recipientName,
      actionUrl: message.resetUrl,
      expiresInMinutes: message.expiresInMinutes,
      correlationId: message.correlationId,
    });
  }

  public getSentMessages(): readonly MockRecordedEmail[] {
    return [...this.outbox];
  }

  public clear(): void {
    this.outbox.length = 0;
  }

  private recordMessage(
    type: 'EMAIL_VERIFY' | 'PASSWORD_RESET',
    payload: Omit<MockRecordedEmail, 'type' | 'messageId' | 'acceptedAt'>
  ): EmailSendResult {
    if (!payload.to || !payload.actionUrl) {
      throw new AuthServiceError('EMAIL_DELIVERY_FAILED', 'Email recipient and action URL are required', 400);
    }
    const messageId = `mock-${crypto.randomUUID()}`;
    const acceptedAt = new Date().toISOString();

    if (this.outbox.length >= this.maxOutboxSize) {
      this.outbox.shift();
    }
    this.outbox.push({
      type,
      ...payload,
      messageId,
      acceptedAt,
    });

    return {
      provider: 'mock',
      messageId,
      acceptedAt,
    };
  }
}

export interface ResendEmailProviderOptions {
  apiKey?: string;
  fromAddress: string;
  apiBaseUrl?: string;
}

/**
 * Production transactional email adapter for Resend REST API.
 * Phase B1 prepares the interface and fail-closed configuration guard without sending live emails.
 */
export class ResendEmailProvider implements EmailProvider {
  public readonly providerName = 'resend' as const;
  private readonly apiKey?: string;
  private readonly fromAddress: string;
  private readonly apiBaseUrl: string;

  constructor(options: ResendEmailProviderOptions) {
    this.apiKey = options.apiKey;
    this.fromAddress = options.fromAddress;
    this.apiBaseUrl = options.apiBaseUrl || 'https://api.resend.com';
  }

  public async sendVerificationEmail(message: VerificationEmailMessage): Promise<EmailSendResult> {
    return this.dispatch({
      to: message.to,
      subject: 'Verify your AuditTrail AI account',
      text: `Verify your email address using this single-use link (expires in ${message.expiresInMinutes} minutes): ${message.verificationUrl}`,
    });
  }

  public async sendPasswordResetEmail(message: PasswordResetEmailMessage): Promise<EmailSendResult> {
    return this.dispatch({
      to: message.to,
      subject: 'Reset your AuditTrail AI password',
      text: `Reset your password using this single-use link (expires in ${message.expiresInMinutes} minutes): ${message.resetUrl}`,
    });
  }

  private async dispatch(payload: {
    to: string;
    subject: string;
    text: string;
  }): Promise<EmailSendResult> {
    if (!this.apiKey || this.apiKey.trim() === '' || this.apiKey === 'your-resend-api-key') {
      throw new AuthServiceError(
        'EMAIL_DELIVERY_FAILED',
        'Resend email provider requires a valid RESEND_API_KEY configuration',
        500
      );
    }

    const response = await fetch(`${this.apiBaseUrl}/emails`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: this.fromAddress,
        to: [payload.to],
        subject: payload.subject,
        text: payload.text,
      }),
    });

    if (!response.ok) {
      throw new AuthServiceError(
        'EMAIL_DELIVERY_FAILED',
        `Email provider rejected delivery request with status ${response.status}`,
        502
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
    });
  }
  return new MockEmailProvider();
}

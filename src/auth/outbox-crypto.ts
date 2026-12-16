import crypto from 'crypto';
import { AuthServiceError } from './types';

export type OutboxTemplateType =
  | 'EMAIL_VERIFY'
  | 'RESEND_EMAIL_VERIFY'
  | 'PASSWORD_RESET'
  | 'PASSWORD_RESET_NOTIFICATION';

export interface OutboxAadMetadata {
  organizationId: string;
  userId: string;
  templateType: OutboxTemplateType;
  idempotencyKey: string;
  recipientEmail?: string;
}

export interface OutboxEmailPayload {
  actionUrl?: string;
  recipientName?: string;
  expiresInMinutes?: number;
  correlationId?: string;
  occurredAt?: string;
}

export interface OutboxCryptoOptions {
  activeKeyId: string;
  activeKey: string;
  previousKeys?: Record<string, string>;
}

const KEY_ID_REGEX = /^[A-Za-z0-9._-]{1,64}$/;
const HEX_64_REGEX = /^[0-9a-f]{64}$/i;
const AES_256_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

/**
 * Decodes an explicit 32-byte key from hex (64 chars) or base64/base64url.
 * Fails closed on wrong length, invalid format, or empty input.
 * Never logs or echoes key material in error messages.
 */
export function decodeOutboxKeyMaterial(rawKey: string, label: string): Buffer {
  if (typeof rawKey !== 'string' || rawKey.trim().length === 0) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `Outbox encryption key (${label}) must be provided`,
      500
    );
  }

  const trimmed = rawKey.trim();
  let decoded: Buffer;

  if (HEX_64_REGEX.test(trimmed)) {
    decoded = Buffer.from(trimmed, 'hex');
  } else {
    const normalized = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLen);
    if (!/^[A-Za-z0-9+/=]+$/.test(padded)) {
      throw new AuthServiceError(
        'OUTBOX_CRYPTO_INVALID',
        `Outbox encryption key (${label}) has an unsupported encoding`,
        500
      );
    }
    decoded = Buffer.from(padded, 'base64');
  }

  if (decoded.length !== AES_256_KEY_BYTES) {
    throw new AuthServiceError(
      'OUTBOX_CRYPTO_INVALID',
      `Outbox encryption key (${label}) must decode to exactly 32 bytes`,
      500
    );
  }

  return decoded;
}

function validateKeyId(keyId: string, label: string): string {
  if (typeof keyId !== 'string' || !KEY_ID_REGEX.test(keyId.trim())) {
    throw new AuthServiceError(
      'AUTH_CONFIG_INVALID',
      `Outbox encryption key ID (${label}) must match [A-Za-z0-9._-]{1,64}`,
      500
    );
  }
  return keyId.trim();
}

function buildAadBuffer(aad: OutboxAadMetadata): Buffer {
  if (!aad.organizationId || !aad.userId || !aad.templateType || !aad.idempotencyKey) {
    throw new AuthServiceError(
      'OUTBOX_CRYPTO_INVALID',
      'All AAD binding fields (organizationId, userId, templateType, idempotencyKey) are required',
      500
    );
  }
  const normalizedRecipient =
    typeof aad.recipientEmail === 'string' && aad.recipientEmail.trim().length > 0
      ? `|${aad.recipientEmail.trim().toLowerCase()}`
      : '';
  return Buffer.from(
    `${aad.organizationId}|${aad.userId}|${aad.templateType}|${aad.idempotencyKey}${normalizedRecipient}`,
    'utf8'
  );
}

/**
 * Parses AUTH_OUTBOX_PREVIOUS_KEYS formatted either as JSON object
 * (e.g. '{"k1":"<base64>"}') or comma-separated pairs ('k1=<base64>,k2=<base64>').
 */
export function parsePreviousOutboxKeys(raw: string | undefined): Record<string, string> {
  if (!raw || raw.trim() === '') {
    return {};
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'AUTH_OUTBOX_PREVIOUS_KEYS JSON syntax is invalid',
        500
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'AUTH_OUTBOX_PREVIOUS_KEYS must be a key-value map',
        500
      );
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v !== 'string') {
        throw new AuthServiceError(
          'AUTH_CONFIG_INVALID',
          'AUTH_OUTBOX_PREVIOUS_KEYS values must be encoded key strings',
          500
        );
      }
      out[k] = v;
    }
    return out;
  }

  const out: Record<string, string> = {};
  for (const segment of trimmed.split(',')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'AUTH_OUTBOX_PREVIOUS_KEYS entries must follow kid=key format',
        500
      );
    }
    const kid = segment.slice(0, eqIndex).trim();
    const keyVal = segment.slice(eqIndex + 1).trim();
    out[kid] = keyVal;
  }
  return out;
}

/**
 * Authenticated AES-256-GCM encryption for transactional email outbox payloads
 * with key-versioned envelopes (v1:<kid>:<iv>:<tag>:<ciphertext>) and strict AAD binding.
 */
export class OutboxCrypto {
  private readonly activeKeyId: string;
  private readonly keyRing: ReadonlyMap<string, Buffer>;

  constructor(options: OutboxCryptoOptions) {
    this.activeKeyId = validateKeyId(options.activeKeyId, 'AUTH_OUTBOX_ENCRYPTION_KEY_ID');
    const keys = new Map<string, Buffer>();
    keys.set(
      this.activeKeyId,
      decodeOutboxKeyMaterial(options.activeKey, 'AUTH_OUTBOX_ENCRYPTION_KEY')
    );

    if (options.previousKeys) {
      for (const [rawKid, rawKey] of Object.entries(options.previousKeys)) {
        const kid = validateKeyId(rawKid, `previousKeys.${rawKid}`);
        if (kid === this.activeKeyId) {
          throw new AuthServiceError(
            'AUTH_CONFIG_INVALID',
            'Previous key ID cannot duplicate active AUTH_OUTBOX_ENCRYPTION_KEY_ID',
            500
          );
        }
        keys.set(kid, decodeOutboxKeyMaterial(rawKey, `previousKeys.${kid}`));
      }
    }

    this.keyRing = keys;
  }

  public getActiveKeyId(): string {
    return this.activeKeyId;
  }

  public encrypt(payload: OutboxEmailPayload, aadMetadata: OutboxAadMetadata): string {
    const activeKey = this.keyRing.get(this.activeKeyId);
    if (!activeKey) {
      throw new AuthServiceError('OUTBOX_CRYPTO_KEY_NOT_FOUND', 'Active outbox key unavailable', 500);
    }

    const aad = buildAadBuffer(aadMetadata);
    const iv = crypto.randomBytes(GCM_IV_BYTES);
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');

    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', activeKey, iv);
      cipher.setAAD(aad);
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();

      return [
        'v1',
        this.activeKeyId,
        iv.toString('base64url'),
        tag.toString('base64url'),
        encrypted.toString('base64url'),
      ].join(':');
    } catch {
      throw new AuthServiceError('OUTBOX_ENCRYPTION_FAILED', 'Failed to encrypt outbox payload', 500);
    }
  }

  public decrypt(envelope: string, aadMetadata: OutboxAadMetadata): OutboxEmailPayload {
    if (typeof envelope !== 'string' || envelope.length === 0) {
      throw new AuthServiceError('OUTBOX_DECRYPTION_FAILED', 'Encrypted outbox envelope is empty', 500);
    }

    const parts = envelope.split(':');
    if (parts.length !== 5 || parts[0] !== 'v1') {
      throw new AuthServiceError(
        'OUTBOX_DECRYPTION_FAILED',
        'Unsupported encrypted outbox envelope format',
        500
      );
    }

    const [, kid, ivB64, tagB64, ciphertextB64] = parts;
    if (!KEY_ID_REGEX.test(kid)) {
      throw new AuthServiceError('OUTBOX_DECRYPTION_FAILED', 'Invalid key ID in envelope', 500);
    }

    // Strict key resolution by explicit kid — NEVER falls back to another key
    const key = this.keyRing.get(kid);
    if (!key) {
      throw new AuthServiceError(
        'OUTBOX_CRYPTO_KEY_NOT_FOUND',
        `Required decryption key ID '${kid}' is not configured`,
        500
      );
    }

    const iv = Buffer.from(ivB64, 'base64url');
    const tag = Buffer.from(tagB64, 'base64url');
    const ciphertext = Buffer.from(ciphertextB64, 'base64url');

    if (iv.length !== GCM_IV_BYTES || tag.length !== GCM_TAG_BYTES || ciphertext.length === 0) {
      throw new AuthServiceError(
        'OUTBOX_DECRYPTION_FAILED',
        'Malformed encrypted outbox envelope components',
        500
      );
    }

    const aad = buildAadBuffer(aadMetadata);

    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      const parsed = JSON.parse(decrypted.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Invalid payload object');
      }
      return parsed as OutboxEmailPayload;
    } catch {
      throw new AuthServiceError(
        'OUTBOX_DECRYPTION_FAILED',
        'Outbox payload authentication or decryption failed',
        500
      );
    }
  }
}

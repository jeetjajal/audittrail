import crypto from 'crypto';
import { AuthMethod, AuthServiceError } from './types';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENSITIVE_KEY_PATTERN =
  /pass(word)?|hash|secret|token|jwt|bearer|authorization|api[-_]?key|verifier|oauth[-_]?code|cookie/i;
const JWT_VALUE_PATTERN = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;
const BEARER_VALUE_PATTERN = /^Bearer\s+.+/i;

export interface GeneratedTokenPair {
  rawToken: string;
  tokenHash: string;
}

export interface SecurityEventInput {
  eventType: string;
  outcome: 'SUCCESS' | 'FAILURE' | 'REJECTED';
  authMethod?: AuthMethod;
  organizationId?: string;
  actorId?: string;
  correlationId?: string;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface SecurityLogger {
  info: (obj: Record<string, unknown>, msg?: string) => void;
  warn: (obj: Record<string, unknown>, msg?: string) => void;
  error: (obj: Record<string, unknown>, msg?: string) => void;
}

export function isValidUuid(value: string | undefined | null): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Generates a cryptographically secure URL-safe opaque token.
 * Defaults to 32 random bytes (256 bits of entropy).
 */
export function generateOpaqueToken(byteLength: number = 32): string {
  if (!Number.isInteger(byteLength) || byteLength < 32 || byteLength > 128) {
    throw new AuthServiceError(
      'INVALID_TOKEN',
      'Token byte length must be an integer between 32 and 128',
      500
    );
  }
  return crypto.randomBytes(byteLength).toString('base64url');
}

/**
 * Computes a lowercase 64-character SHA-256 hex digest matching PostgreSQL CHAR(64).
 */
export function hashTokenSha256(rawToken: string): string {
  if (typeof rawToken !== 'string' || rawToken.length === 0) {
    throw new AuthServiceError('INVALID_TOKEN', 'Token value must be a non-empty string', 400);
  }
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function generateTokenPair(byteLength: number = 32): GeneratedTokenPair {
  const rawToken = generateOpaqueToken(byteLength);
  const tokenHash = hashTokenSha256(rawToken);
  return { rawToken, tokenHash };
}

/**
 * Constant-time string equality check via fixed-length SHA-256 digest comparison.
 * Avoids early-return length leaks for secrets and tokens.
 */
export function constantTimeEqual(left: string, right: string): boolean {
  if (typeof left !== 'string' || typeof right !== 'string') {
    return false;
  }
  const leftDigest = crypto.createHash('sha256').update(left, 'utf8').digest();
  const rightDigest = crypto.createHash('sha256').update(right, 'utf8').digest();
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

/**
 * Deeply redacts credentials, secrets, passwords, JWTs, OAuth codes, and API keys
 * before values enter logs or sanitized error metadata.
 */
export function redactSensitiveData(value: unknown, depth: number = 0): unknown {
  if (depth > 5) {
    return '[TRUNCATED]';
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    if (JWT_VALUE_PATTERN.test(value) || BEARER_VALUE_PATTERN.test(value)) {
      return '[REDACTED]';
    }
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactSensitiveData(entryVal, depth + 1);
      }
    }
    return out;
  }
  return '[UNSERIALIZABLE]';
}

export function logSecurityEvent(logger: SecurityLogger, event: SecurityEventInput): void {
  const sanitizedPayload = {
    category: 'AUTH_SECURITY_EVENT',
    eventType: event.eventType,
    outcome: event.outcome,
    authMethod: event.authMethod,
    organizationId: event.organizationId,
    actorId: event.actorId,
    correlationId: event.correlationId,
    reason: event.reason ? redactSensitiveData(event.reason) : undefined,
    metadata: event.metadata ? redactSensitiveData(event.metadata) : undefined,
    timestamp: new Date().toISOString(),
  };

  if (event.outcome === 'SUCCESS') {
    logger.info(sanitizedPayload, `Security event: ${event.eventType}`);
  } else {
    logger.warn(sanitizedPayload, `Security event: ${event.eventType}`);
  }
}

if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') {
  console.info(JSON.stringify({ event: 'ARGON2_IMPORT_BEGIN' }));
}

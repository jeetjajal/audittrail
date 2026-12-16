export type AuthMethod = 'FORGE' | 'ATLASSIAN_3LO' | 'EMAIL_PASSWORD';

export interface AtlassianIdentityMetadata {
  cloudId?: string;
  installationId?: string;
  accountId?: string;
  isAppInvocation?: boolean;
}

export interface AuthContext {
  readonly actorId: string;
  readonly organizationId: string;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly authMethod: AuthMethod;
  readonly authenticatedAt: Date;
  readonly sessionId?: string;
  readonly atlassian?: AtlassianIdentityMetadata;
}

export type AuthErrorCode =
  | 'UNAUTHORIZED'
  | 'INVALID_CREDENTIALS'
  | 'TOKEN_EXPIRED'
  | 'INVALID_TOKEN'
  | 'FORBIDDEN'
  | 'INVALID_AUTH_CONTEXT'
  | 'AUTH_CONFIG_INVALID'
  | 'TENANT_INACTIVE'
  | 'USER_INACTIVE'
  | 'IDENTITY_NOT_FOUND'
  | 'WEAK_PASSWORD'
  | 'PASSWORD_HASH_FAILED'
  | 'EMAIL_DELIVERY_FAILED'
  | 'REGISTRATION_CONFLICT'
  | 'RATE_LIMITED'
  | 'CSRF_INVALID'
  | 'SERVICE_UNAVAILABLE'
  | 'OUTBOX_CRYPTO_INVALID'
  | 'OUTBOX_CRYPTO_KEY_NOT_FOUND'
  | 'OUTBOX_ENCRYPTION_FAILED'
  | 'OUTBOX_DECRYPTION_FAILED';

export class AuthServiceError extends Error {
  public readonly code: AuthErrorCode;
  public readonly statusCode: number;

  constructor(code: AuthErrorCode, message: string, statusCode: number = 401) {
    super(message);
    this.name = 'AuthServiceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface PreAuthEmailLookupRow {
  organizationId: string;
  userId: string;
  isActive: boolean;
  emailVerifiedAt: Date | null;
}

export interface PreAuthAtlassianLookupRow {
  organizationId: string;
  orgIsActive: boolean;
  userId: string | null;
  userIsActive: boolean | null;
}

export interface PreAuthActionTokenLookupRow {
  organizationId: string;
  userId: string;
}

export interface PreAuthRefreshSessionLookupRow {
  organizationId: string;
  sessionId: string;
  familyId: string;
  userId: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    authContext?: AuthContext;
  }
}

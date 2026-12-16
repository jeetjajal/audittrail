import { Pool, PoolClient } from 'pg';
import { dbPool, withTenantTransaction } from '../middleware/tenant-context';
import { AuthenticatedForgeContext } from '../middleware/fit-verifier';
import {
  AtlassianIdentityMetadata,
  AuthContext,
  AuthMethod,
  AuthServiceError,
  PreAuthActionTokenLookupRow,
  PreAuthAtlassianLookupRow,
  PreAuthEmailLookupRow,
  PreAuthRefreshSessionLookupRow,
} from './types';
import { hashTokenSha256, isValidUuid } from './security-utils';

export type TenantTransactionRunner = <T>(
  organizationId: string,
  callback: (client: PoolClient) => Promise<T>
) => Promise<T>;

export interface ResolveAuthContextInput {
  organizationId: string;
  actorId: string;
  authMethod: AuthMethod;
  authenticatedAt?: Date;
  sessionId?: string;
  atlassian?: AtlassianIdentityMetadata;
}

const VALID_AUTH_METHODS = new Set<AuthMethod>(['FORGE', 'ATLASSIAN_3LO', 'EMAIL_PASSWORD']);

export class AuthContextService {
  private readonly pool: Pool;
  private readonly runInTenantTx: TenantTransactionRunner;

  constructor(
    pool: Pool = dbPool,
    runInTenantTx: TenantTransactionRunner = withTenantTransaction
  ) {
    this.pool = pool;
    this.runInTenantTx = runInTenantTx;
  }

  /**
   * Pre-authentication lookup via SECURITY DEFINER function fn_auth_lookup_user_by_email.
   * Returns only non-secret routing identifiers so caller can enter withTenantTransaction().
   */
  public async lookupUserByEmail(email: string): Promise<PreAuthEmailLookupRow | null> {
    if (typeof email !== 'string' || email.trim().length === 0) {
      return null;
    }

    const res = await this.pool.query<{
      organization_id: string;
      user_id: string;
      is_active: boolean;
      email_verified_at: Date | null;
    }>(
      `SELECT organization_id, user_id, is_active, email_verified_at
       FROM fn_auth_lookup_user_by_email($1);`,
      [email.trim()]
    );

    if (res.rows.length === 0) {
      return null;
    }

    const row = res.rows[0];
    return {
      organizationId: row.organization_id,
      userId: row.user_id,
      isActive: row.is_active,
      emailVerifiedAt: row.email_verified_at,
    };
  }

  /**
   * Pre-authentication lookup via SECURITY DEFINER function fn_auth_lookup_atlassian_identity.
   */
  public async lookupAtlassianIdentity(
    cloudId: string,
    accountId: string
  ): Promise<PreAuthAtlassianLookupRow | null> {
    if (!cloudId || !accountId) {
      return null;
    }

    const res = await this.pool.query<{
      organization_id: string;
      org_is_active: boolean;
      user_id: string | null;
      user_is_active: boolean | null;
    }>(
      `SELECT organization_id, org_is_active, user_id, user_is_active
       FROM fn_auth_lookup_atlassian_identity($1, $2);`,
      [cloudId, accountId]
    );

    if (res.rows.length === 0) {
      return null;
    }

    const row = res.rows[0];
    return {
      organizationId: row.organization_id,
      orgIsActive: row.org_is_active,
      userId: row.user_id,
      userIsActive: row.user_is_active,
    };
  }

  /**
   * Pre-authentication lookup via SECURITY DEFINER function fn_auth_lookup_action_token.
   * Hashes the raw token with SHA-256 before querying the database.
   */
  public async lookupActionToken(
    tokenType: 'EMAIL_VERIFY' | 'PASSWORD_RESET',
    rawToken: string
  ): Promise<PreAuthActionTokenLookupRow | null> {
    if (typeof rawToken !== 'string' || rawToken.trim().length === 0) {
      return null;
    }

    const tokenHash = hashTokenSha256(rawToken);
    const res = await this.pool.query<{
      organization_id: string;
      user_id: string;
    }>(
      `SELECT organization_id, user_id
       FROM fn_auth_lookup_action_token($1, $2);`,
      [tokenType, tokenHash]
    );

    if (res.rows.length === 0) {
      return null;
    }

    const row = res.rows[0];
    return {
      organizationId: row.organization_id,
      userId: row.user_id,
    };
  }

  /**
   * Pre-authentication lookup via SECURITY DEFINER function fn_auth_lookup_refresh_session.
   * Hashes the raw refresh token with SHA-256 before querying the database.
   */
  public async lookupRefreshSession(
    rawRefreshToken: string
  ): Promise<PreAuthRefreshSessionLookupRow | null> {
    if (typeof rawRefreshToken !== 'string' || rawRefreshToken.trim().length === 0) {
      return null;
    }

    const tokenHash = hashTokenSha256(rawRefreshToken);
    const res = await this.pool.query<{
      organization_id: string;
      session_id: string;
      family_id: string;
      user_id: string;
    }>(
      `SELECT organization_id, session_id, family_id, user_id
       FROM fn_auth_lookup_refresh_session($1);`,
      [tokenHash]
    );

    if (res.rows.length === 0) {
      return null;
    }

    const row = res.rows[0];
    return {
      organizationId: row.organization_id,
      sessionId: row.session_id,
      familyId: row.family_id,
      userId: row.user_id,
    };
  }

  /**
   * Resolves a verified actor & tenant inside withTenantTransaction() so PostgreSQL RLS
   * enforces strict organization isolation on all identity, role, and permission queries.
   */
  public async resolveAuthenticatedContext(input: ResolveAuthContextInput): Promise<AuthContext> {
    if (!isValidUuid(input.organizationId) || !isValidUuid(input.actorId)) {
      throw new AuthServiceError(
        'INVALID_AUTH_CONTEXT',
        'Valid organizationId and actorId UUIDs are required to resolve AuthContext',
        401
      );
    }
    if (!VALID_AUTH_METHODS.has(input.authMethod)) {
      throw new AuthServiceError('INVALID_AUTH_CONTEXT', 'Unsupported authentication method', 401);
    }
    if (input.sessionId !== undefined && !isValidUuid(input.sessionId)) {
      throw new AuthServiceError('INVALID_AUTH_CONTEXT', 'Invalid sessionId UUID', 401);
    }

    return this.runInTenantTx(input.organizationId, async (client) => {
      const orgRes = await client.query<{ id: string; is_active: boolean }>(
        `SELECT id, is_active FROM organizations WHERE id = $1 LIMIT 1;`,
        [input.organizationId]
      );
      if (orgRes.rows.length === 0) {
        throw new AuthServiceError('IDENTITY_NOT_FOUND', 'Organization not found', 403);
      }
      if (!orgRes.rows[0].is_active) {
        throw new AuthServiceError('TENANT_INACTIVE', 'Organization account is inactive', 403);
      }

      const userRes = await client.query<{
        id: string;
        is_active: boolean;
        atlassian_account_id: string | null;
      }>(
        `SELECT id, is_active, atlassian_account_id
         FROM users
         WHERE organization_id = $1 AND id = $2
         LIMIT 1;`,
        [input.organizationId, input.actorId]
      );
      if (userRes.rows.length === 0) {
        throw new AuthServiceError('IDENTITY_NOT_FOUND', 'User account not found in organization', 401);
      }
      if (!userRes.rows[0].is_active) {
        throw new AuthServiceError('USER_INACTIVE', 'User account is deactivated', 403);
      }

      if (input.authMethod === 'EMAIL_PASSWORD' && input.sessionId) {
        const sessionRes = await client.query<{ id: string }>(
          `SELECT id
           FROM refresh_sessions
           WHERE organization_id = $1
             AND id = $2
             AND user_id = $3
             AND revoked_at IS NULL
             AND used_at IS NULL
             AND expires_at > CURRENT_TIMESTAMP
           LIMIT 1;`,
          [input.organizationId, input.sessionId, input.actorId]
        );
        if (sessionRes.rows.length === 0) {
          throw new AuthServiceError('INVALID_TOKEN', 'Session has been revoked or expired', 401);
        }
      }

      const rolesRes = await client.query<{ code: string }>(
        `SELECT DISTINCT r.code
         FROM user_roles ur
         JOIN roles r ON ur.organization_id = r.organization_id AND ur.role_id = r.id
         WHERE ur.organization_id = $1 AND ur.user_id = $2
         ORDER BY r.code ASC;`,
        [input.organizationId, input.actorId]
      );

      const permsRes = await client.query<{ code: string }>(
        `SELECT DISTINCT p.code
         FROM user_roles ur
         JOIN role_permissions rp ON ur.organization_id = rp.organization_id AND ur.role_id = rp.role_id
         JOIN permissions p ON rp.permission_id = p.id
         WHERE ur.organization_id = $1 AND ur.user_id = $2
         ORDER BY p.code ASC;`,
        [input.organizationId, input.actorId]
      );

      const context = AuthContextService.normalizeContext({
        actorId: input.actorId,
        organizationId: input.organizationId,
        roles: rolesRes.rows.map((row) => row.code),
        permissions: permsRes.rows.map((row) => row.code),
        authMethod: input.authMethod,
        authenticatedAt: input.authenticatedAt ?? new Date(),
        sessionId: input.sessionId,
        atlassian: input.atlassian ?? (userRes.rows[0].atlassian_account_id
          ? { accountId: userRes.rows[0].atlassian_account_id }
          : undefined),
      });

      return AuthContextService.validateAuthContext(context);
    });
  }

  /**
   * Bridge helper for resolving a verified Forge FIT invocation into a normalized AuthContext
   * when an installation organization and Atlassian user accountId are mapped in PostgreSQL.
   */
  public async resolveForgeContext(
    forgeContext: AuthenticatedForgeContext,
    organizationId: string
  ): Promise<AuthContext> {
    if (!isValidUuid(organizationId) || !forgeContext.accountId) {
      throw new AuthServiceError(
        'INVALID_AUTH_CONTEXT',
        'Forge AuthContext resolution requires a valid organizationId and user accountId',
        401
      );
    }

    const userRow = await this.runInTenantTx(organizationId, async (client) => {
      const res = await client.query<{ id: string }>(
        `SELECT id FROM users
         WHERE organization_id = $1 AND atlassian_account_id = $2 AND is_active = TRUE
         LIMIT 1;`,
        [organizationId, forgeContext.accountId]
      );
      return res.rows[0] ?? null;
    });

    if (!userRow) {
      throw new AuthServiceError(
        'IDENTITY_NOT_FOUND',
        'No active user matches the verified Atlassian account in this tenant',
        403
      );
    }

    return this.resolveAuthenticatedContext({
      organizationId,
      actorId: userRow.id,
      authMethod: 'FORGE',
      atlassian: {
        installationId: forgeContext.installationId,
        cloudId: forgeContext.cloudId,
        accountId: forgeContext.accountId,
        isAppInvocation: forgeContext.isAppInvocation,
      },
    });
  }

  public static normalizeContext(context: AuthContext): AuthContext {
    const uniqueRoles = Object.freeze([...new Set(context.roles)].sort());
    const uniquePermissions = Object.freeze([...new Set(context.permissions)].sort());
    const normalized: AuthContext = {
      actorId: context.actorId,
      organizationId: context.organizationId,
      roles: uniqueRoles,
      permissions: uniquePermissions,
      authMethod: context.authMethod,
      authenticatedAt: new Date(context.authenticatedAt.getTime()),
      ...(context.sessionId ? { sessionId: context.sessionId } : {}),
      ...(context.atlassian ? { atlassian: Object.freeze({ ...context.atlassian }) } : {}),
    };
    return Object.freeze(normalized);
  }

  /**
   * Fail-closed validator ensuring an AuthContext cannot be constructed with missing
   * or malformed identity/tenant fields.
   */
  public static validateAuthContext(context: AuthContext | undefined | null): AuthContext {
    if (!context) {
      throw new AuthServiceError('INVALID_AUTH_CONTEXT', 'Authentication context is missing', 401);
    }
    if (!isValidUuid(context.actorId)) {
      throw new AuthServiceError('INVALID_AUTH_CONTEXT', 'Invalid actorId in authentication context', 401);
    }
    if (!isValidUuid(context.organizationId)) {
      throw new AuthServiceError(
        'INVALID_AUTH_CONTEXT',
        'Invalid organizationId in authentication context',
        401
      );
    }
    if (!VALID_AUTH_METHODS.has(context.authMethod)) {
      throw new AuthServiceError(
        'INVALID_AUTH_CONTEXT',
        'Invalid authMethod in authentication context',
        401
      );
    }
    if (!(context.authenticatedAt instanceof Date) || Number.isNaN(context.authenticatedAt.getTime())) {
      throw new AuthServiceError(
        'INVALID_AUTH_CONTEXT',
        'Invalid authenticatedAt timestamp in authentication context',
        401
      );
    }
    if (!Array.isArray(context.roles) || !Array.isArray(context.permissions)) {
      throw new AuthServiceError(
        'INVALID_AUTH_CONTEXT',
        'Roles and permissions must be arrays in authentication context',
        401
      );
    }
    if (context.sessionId !== undefined && !isValidUuid(context.sessionId)) {
      throw new AuthServiceError(
        'INVALID_AUTH_CONTEXT',
        'Invalid sessionId in authentication context',
        401
      );
    }
    return context;
  }
}

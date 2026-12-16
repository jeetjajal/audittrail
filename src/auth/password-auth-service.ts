import crypto from 'crypto';
import net from 'net';
import { Pool } from 'pg';
import { dbPool, withTenantTransaction } from '../middleware/tenant-context';
import { AuditService } from '../services/audit-service';
import { AuthConfig } from './auth-config';
import { AuthContextService, TenantTransactionRunner } from './auth-context-service';
import { EmailOutboxService } from './email-outbox-service';
import { EmailProvider } from './email-provider';
import { PasswordService } from './password-service';
import { SecurityLogger, isValidUuid, logSecurityEvent } from './security-utils';
import { TokenService } from './token-service';
import { AuthContext, AuthMethod, AuthServiceError } from './types';

export interface RequestClientMeta {
  ipAddress?: string;
  userAgent?: string;
  correlationId?: string;
  idempotencyKey?: string;
  logger?: SecurityLogger;
}

export interface RegisterOrganizationInput {
  organizationName: string;
  organizationSlug?: string;
  email: string;
  password: string;
  fullName: string;
  jobTitle?: string;
  department?: string;
}

export interface GenericRegistrationResponse {
  status: 'VERIFICATION_REQUIRED';
  message: string;
}

export interface GenericResetRequestResponse {
  status: 'RESET_REQUEST_ACCEPTED';
  message: string;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface AuthenticatedSessionResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  refreshToken: string;
  refreshExpiresAt: Date;
  authContext: AuthContext;
  user: {
    id: string;
    email: string;
    fullName: string;
    roles: readonly string[];
    permissions: readonly string[];
  };
  organization: {
    id: string;
    name: string;
    slug: string;
  };
}

export interface RefreshedSessionResult {
  accessToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  refreshToken: string;
  refreshExpiresAt: Date;
}

export interface PasswordAuthServiceDeps {
  pool?: Pool;
  runInTenantTx?: TenantTransactionRunner;
  passwordService: PasswordService;
  tokenService: TokenService;
  authContextService: AuthContextService;
  emailProvider: EmailProvider;
  authConfig: AuthConfig;
  emailOutboxService?: EmailOutboxService;
}

const GENERIC_REGISTER_MESSAGE =
  'If the registration details are eligible, a verification email has been sent.';
const GENERIC_RESEND_VERIFY_MESSAGE =
  'If an unverified eligible account exists, a verification email has been sent.';
const GENERIC_FORGOT_PASSWORD_MESSAGE =
  'If an eligible account exists for this email, password reset instructions have been sent.';

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function normalizeIpAddress(rawIp?: string): string | null {
  if (!rawIp || typeof rawIp !== 'string') {
    return null;
  }
  const trimmed = rawIp.trim();
  const unmapped = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  return net.isIP(unmapped) !== 0 ? unmapped : null;
}

function deriveSlug(organizationName: string, requestedSlug?: string): string {
  if (requestedSlug) {
    return requestedSlug.trim().toLowerCase();
  }
  const base = organizationName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const suffix = crypto.randomBytes(3).toString('hex');
  return `${base || 'org'}-${suffix}`;
}

export class PasswordAuthService {
  private readonly pool: Pool;
  private readonly runInTenantTx: TenantTransactionRunner;
  private readonly passwordService: PasswordService;
  private readonly tokenService: TokenService;
  private readonly authContextService: AuthContextService;
  private readonly emailProvider: EmailProvider;
  private readonly authConfig: AuthConfig;
  private readonly emailOutboxService?: EmailOutboxService;
  private dummyHashPromise: Promise<string>;

  constructor(deps: PasswordAuthServiceDeps) {
    this.pool = deps.pool ?? dbPool;
    this.runInTenantTx = deps.runInTenantTx ?? withTenantTransaction;
    this.passwordService = deps.passwordService;
    this.tokenService = deps.tokenService;
    this.authContextService = deps.authContextService;
    this.emailProvider = deps.emailProvider;
    this.authConfig = deps.authConfig;
    this.emailOutboxService = deps.emailOutboxService;
    // Eagerly compute dummy hash once outside request latency path for timing parity
    this.dummyHashPromise = this.passwordService.hashPassword('DummyTimingBalanceSecret#2026!');
  }

  private async runDummyPasswordCheck(candidatePassword: string): Promise<void> {
    const dummyHash = await this.dummyHashPromise;
    await this.passwordService.verifyPassword(dummyHash, candidatePassword);
  }

  private emitSecurityLog(
    meta: RequestClientMeta,
    payload: Parameters<typeof logSecurityEvent>[1]
  ): void {
    if (meta.logger) {
      logSecurityEvent(meta.logger, {
        ...payload,
        correlationId: meta.correlationId,
      });
    }
  }

  /**
   * Registers a new standalone organization + initial least-privilege ORG_ADMIN user,
   * hashes password with Argon2id, creates hashed single-use EMAIL_VERIFY token,
   * records audit trail, and dispatches verification email before committing.
   * Never reveals whether the email belongs to an existing account.
   */
  public async registerOrganization(
    input: RegisterOrganizationInput,
    meta: RequestClientMeta = {}
  ): Promise<GenericRegistrationResponse> {
    const email = normalizeEmail(input.email);
    PasswordService.validatePasswordPolicy(input.password);

    const existingLookup = await this.authContextService.lookupUserByEmail(email);
    if (existingLookup) {
      await this.runDummyPasswordCheck(input.password);
      this.emitSecurityLog(meta, {
        eventType: 'AUTH_REGISTER_DUPLICATE_EMAIL_SUPPRESSED',
        outcome: 'REJECTED',
        authMethod: 'EMAIL_PASSWORD',
      });
      return {
        status: 'VERIFICATION_REQUIRED',
        message: GENERIC_REGISTER_MESSAGE,
      };
    }

    const organizationId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const roleId = crypto.randomUUID();
    const slug = deriveSlug(input.organizationName, input.organizationSlug);
    const passwordHash = await this.passwordService.hashPassword(input.password);
    const verificationToken = this.tokenService.generateActionToken(
      this.authConfig.verificationTokenTtlSeconds
    );
    const ipAddress = normalizeIpAddress(meta.ipAddress);

    try {
      const outcome = await this.runInTenantTx(organizationId, async (client) => {
        await client.query(
          `INSERT INTO organizations (id, name, slug, is_active)
           VALUES ($1, $2, $3, TRUE);`,
          [organizationId, input.organizationName.trim(), slug]
        );

        await client.query(
          `INSERT INTO users (
             id, organization_id, email, full_name, job_title, department,
             auth_primary_method, email_verified_at, is_active
           ) VALUES ($1, $2, $3, $4, $5, $6, 'EMAIL_PASSWORD', NULL, TRUE);`,
          [
            userId,
            organizationId,
            email,
            input.fullName.trim(),
            input.jobTitle?.trim() || 'Organization Administrator',
            input.department?.trim() || 'Quality & Compliance',
          ]
        );

        await client.query(
          `INSERT INTO roles (id, organization_id, code, name, description, is_system)
           VALUES ($1, $2, 'ORG_ADMIN', 'Organization Administrator',
                   'Tenant-scoped administrator with no platform-wide privileges', TRUE);`,
          [roleId, organizationId]
        );

        // Bind tenant-scoped permissions if global permissions catalog is populated, excluding platform-wide scopes
        await client.query(
          `INSERT INTO role_permissions (organization_id, role_id, permission_id)
           SELECT $1, $2, p.id
           FROM permissions p
           WHERE p.code NOT ILIKE 'PLATFORM_%'
             AND p.code NOT ILIKE 'SUPER_%'
           ON CONFLICT DO NOTHING;`,
          [organizationId, roleId]
        );

        await client.query(
          `INSERT INTO user_roles (organization_id, user_id, role_id)
           VALUES ($1, $2, $3);`,
          [organizationId, userId, roleId]
        );

        await client.query(
          `INSERT INTO user_password_credentials (
             organization_id, user_id, email, password_hash, hash_algorithm
           ) VALUES ($1, $2, $3, $4, 'argon2id');`,
          [organizationId, userId, email, passwordHash]
        );

        await client.query(
          `INSERT INTO auth_action_tokens (
             organization_id, user_id, token_type, token_hash, expires_at
           ) VALUES ($1, $2, 'EMAIL_VERIFY', $3, $4);`,
          [organizationId, userId, verificationToken.tokenHash, verificationToken.expiresAt]
        );

        await AuditService.recordAuditEvent(client, {
          organizationId,
          entityName: 'organizations',
          entityId: organizationId,
          action: 'INSERT',
          actorId: userId,
          correlationId: meta.correlationId,
          reasonForChange: 'Standalone organization and administrator account registered (pending email verification)',
          afterState: {
            slug,
            authPrimaryMethod: 'EMAIL_PASSWORD',
            assignedRole: 'ORG_ADMIN',
          },
          ipAddress: ipAddress ?? undefined,
        });

        const baseUrl = this.authConfig.email.frontendBaseUrl.replace(/\/+$/, '');
        const verificationUrl = `${baseUrl}/verify-email?token=${encodeURIComponent(
          verificationToken.rawToken
        )}`;
        const expiresInMinutes = Math.max(
          1,
          Math.floor(this.authConfig.verificationTokenTtlSeconds / 60)
        );

        if (this.emailOutboxService) {
          const outboxKey =
            meta.idempotencyKey || `email-verify:${verificationToken.tokenHash.slice(0, 32)}`;
          await this.emailOutboxService.enqueueInTransaction(client, {
            organizationId,
            userId,
            templateType: 'EMAIL_VERIFY',
            recipientEmail: email,
            idempotencyKey: outboxKey,
            payload: {
              actionUrl: verificationUrl,
              recipientName: input.fullName.trim(),
              expiresInMinutes,
              correlationId: meta.correlationId,
            },
          });
        }

        return { status: 'CREATED' as const, verificationUrl, expiresInMinutes };
      });

      if (outcome.status === 'CREATED') {
        if (this.emailOutboxService) {
          this.emailOutboxService.kick(organizationId);
        } else {
          try {
            await this.emailProvider.sendVerificationEmail({
              to: email,
              recipientName: input.fullName.trim(),
              verificationUrl: outcome.verificationUrl,
              expiresInMinutes: outcome.expiresInMinutes,
              correlationId: meta.correlationId,
            });
          } catch {
            this.emitSecurityLog(meta, {
              eventType: 'AUTH_VERIFICATION_EMAIL_FAILED_POST_COMMIT',
              outcome: 'FAILURE',
              authMethod: 'EMAIL_PASSWORD',
              organizationId,
              actorId: userId,
            });
            throw new AuthServiceError(
              'EMAIL_DELIVERY_FAILED',
              'Account created pending verification, but verification email could not be delivered. Please retry verification.',
              503
            );
          }
        }

        this.emitSecurityLog(meta, {
          eventType: 'AUTH_ORG_REGISTERED',
          outcome: 'SUCCESS',
          authMethod: 'EMAIL_PASSWORD',
          organizationId,
          actorId: userId,
        });
      }
    } catch (err) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23505') {
        if (pgErr.constraint === 'uq_pw_cred_email_lower') {
          this.emitSecurityLog(meta, {
            eventType: 'AUTH_REGISTER_RACE_DUPLICATE_SUPPRESSED',
            outcome: 'REJECTED',
            authMethod: 'EMAIL_PASSWORD',
          });
          return {
            status: 'VERIFICATION_REQUIRED',
            message: GENERIC_REGISTER_MESSAGE,
          };
        }
        throw new AuthServiceError(
          'REGISTRATION_CONFLICT',
          'Organization identifier is unavailable',
          409
        );
      }
      throw err;
    }

    return {
      status: 'VERIFICATION_REQUIRED',
      message: GENERIC_REGISTER_MESSAGE,
    };
  }

  /**
   * Atomically consumes a single-use EMAIL_VERIFY token and activates email verification.
   */
  public async verifyEmail(
    rawToken: string,
    meta: RequestClientMeta = {}
  ): Promise<{ verified: true }> {
    const lookup = await this.authContextService.lookupActionToken('EMAIL_VERIFY', rawToken);
    if (!lookup) {
      throw new AuthServiceError('INVALID_TOKEN', 'Verification token is invalid or expired', 400);
    }

    const tokenHash = this.tokenService.hashToken(rawToken);
    const ipAddress = normalizeIpAddress(meta.ipAddress);

    const txResult = await this.runInTenantTx(lookup.organizationId, async (client) => {
      const tokenRes = await client.query<{
        id: string;
        expires_at: Date;
        consumed_at: Date | null;
      }>(
        `SELECT id, expires_at, consumed_at
         FROM auth_action_tokens
         WHERE organization_id = $1
           AND user_id = $2
           AND token_type = 'EMAIL_VERIFY'
           AND token_hash = $3
         FOR UPDATE;`,
        [lookup.organizationId, lookup.userId, tokenHash]
      );

      if (tokenRes.rows.length === 0) {
        return 'INVALID' as const;
      }

      const tokenRow = tokenRes.rows[0];
      if (tokenRow.consumed_at !== null || this.tokenService.isTokenExpired(tokenRow.expires_at)) {
        return 'INVALID' as const;
      }

      const consumeRes = await client.query(
        `UPDATE auth_action_tokens
         SET consumed_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1
           AND id = $2
           AND consumed_at IS NULL
         RETURNING id;`,
        [lookup.organizationId, tokenRow.id]
      );

      if (consumeRes.rows.length === 0) {
        return 'INVALID' as const;
      }

      // Invalidate any older unconsumed verification tokens for this user
      await client.query(
        `UPDATE auth_action_tokens
         SET consumed_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1
           AND user_id = $2
           AND token_type = 'EMAIL_VERIFY'
           AND consumed_at IS NULL;`,
        [lookup.organizationId, lookup.userId]
      );

      await client.query(
        `UPDATE users
         SET email_verified_at = COALESCE(email_verified_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1 AND id = $2;`,
        [lookup.organizationId, lookup.userId]
      );

      await AuditService.recordAuditEvent(client, {
        organizationId: lookup.organizationId,
        entityName: 'users',
        entityId: lookup.userId,
        action: 'UPDATE',
        actorId: lookup.userId,
        correlationId: meta.correlationId,
        reasonForChange: 'User email verified via single-use verification token',
        afterState: { emailVerified: true },
        ipAddress: ipAddress ?? undefined,
      });

      return 'VERIFIED' as const;
    });

    if (txResult !== 'VERIFIED') {
      throw new AuthServiceError('INVALID_TOKEN', 'Verification token is invalid or expired', 400);
    }

    this.emitSecurityLog(meta, {
      eventType: 'AUTH_EMAIL_VERIFIED',
      outcome: 'SUCCESS',
      authMethod: 'EMAIL_PASSWORD',
      organizationId: lookup.organizationId,
      actorId: lookup.userId,
    });

    return { verified: true };
  }

  /**
   * Allows safely retrying verification email delivery for unverified active accounts
   * without enumerating whether the email exists.
   */
  public async resendVerificationEmail(
    rawEmail: string,
    meta: RequestClientMeta = {}
  ): Promise<GenericRegistrationResponse> {
    const email = normalizeEmail(rawEmail);
    const lookup = await this.authContextService.lookupUserByEmail(email);

    if (!lookup || !lookup.isActive || lookup.emailVerifiedAt !== null) {
      return {
        status: 'VERIFICATION_REQUIRED',
        message: GENERIC_RESEND_VERIFY_MESSAGE,
      };
    }

    const tokenPair = this.tokenService.generateActionToken(
      this.authConfig.verificationTokenTtlSeconds
    );
    const ipAddress = normalizeIpAddress(meta.ipAddress);

    const eligibleRecipient = await this.runInTenantTx(lookup.organizationId, async (client) => {
      const userRes = await client.query<{ full_name: string; email_verified_at: Date | null }>(
        `SELECT full_name, email_verified_at
         FROM users
         WHERE organization_id = $1 AND id = $2 AND is_active = TRUE
         LIMIT 1;`,
        [lookup.organizationId, lookup.userId]
      );

      if (userRes.rows.length === 0 || userRes.rows[0].email_verified_at !== null) {
        return null;
      }

      await client.query(
        `UPDATE auth_action_tokens
         SET consumed_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1
           AND user_id = $2
           AND token_type = 'EMAIL_VERIFY'
           AND consumed_at IS NULL;`,
        [lookup.organizationId, lookup.userId]
      );

      await client.query(
        `INSERT INTO auth_action_tokens (
           organization_id, user_id, token_type, token_hash, expires_at
         ) VALUES ($1, $2, 'EMAIL_VERIFY', $3, $4);`,
        [lookup.organizationId, lookup.userId, tokenPair.tokenHash, tokenPair.expiresAt]
      );

      await AuditService.recordAuditEvent(client, {
        organizationId: lookup.organizationId,
        entityName: 'auth_action_tokens',
        entityId: lookup.userId,
        action: 'INSERT',
        actorId: lookup.userId,
        correlationId: meta.correlationId,
        reasonForChange: 'Email verification token re-issued for unverified account',
        ipAddress: ipAddress ?? undefined,
      });

      const baseUrl = this.authConfig.email.frontendBaseUrl.replace(/\/+$/, '');
      const verificationUrl = `${baseUrl}/verify-email?token=${encodeURIComponent(
        tokenPair.rawToken
      )}`;
      const expiresInMinutes = Math.max(
        1,
        Math.floor(this.authConfig.verificationTokenTtlSeconds / 60)
      );

      if (this.emailOutboxService) {
        const outboxKey =
          meta.idempotencyKey || `resend-verify:${tokenPair.tokenHash.slice(0, 32)}`;
        await this.emailOutboxService.enqueueInTransaction(client, {
          organizationId: lookup.organizationId,
          userId: lookup.userId,
          templateType: 'RESEND_EMAIL_VERIFY',
          recipientEmail: email,
          idempotencyKey: outboxKey,
          payload: {
            actionUrl: verificationUrl,
            recipientName: userRes.rows[0].full_name,
            expiresInMinutes,
            correlationId: meta.correlationId,
          },
        });
      }

      return {
        recipientName: userRes.rows[0].full_name,
        verificationUrl,
        expiresInMinutes,
      };
    });

    if (eligibleRecipient !== null) {
      if (this.emailOutboxService) {
        this.emailOutboxService.kick(lookup.organizationId);
      } else {
        try {
          await this.emailProvider.sendVerificationEmail({
            to: email,
            recipientName: eligibleRecipient.recipientName,
            verificationUrl: eligibleRecipient.verificationUrl,
            expiresInMinutes: eligibleRecipient.expiresInMinutes,
            correlationId: meta.correlationId,
          });
        } catch {
          throw new AuthServiceError(
            'EMAIL_DELIVERY_FAILED',
            'Verification email could not be delivered. Please retry shortly.',
            503
          );
        }
      }
    }

    return {
      status: 'VERIFICATION_REQUIRED',
      message: GENERIC_RESEND_VERIFY_MESSAGE,
    };
  }

  /**
   * Authenticates email + password credentials using pre-auth SECURITY DEFINER routing,
   * Argon2id verification, lockout policy, verified-email enforcement, short-lived JWT,
   * rotated refresh session family creation, and audit event recording.
   */
  public async login(
    input: LoginInput,
    meta: RequestClientMeta = {}
  ): Promise<AuthenticatedSessionResult> {
    const email = normalizeEmail(input.email);
    const lookup = await this.authContextService.lookupUserByEmail(email);

    if (!lookup) {
      await this.runDummyPasswordCheck(input.password);
      this.emitSecurityLog(meta, {
        eventType: 'AUTH_LOGIN_FAILED',
        outcome: 'FAILURE',
        authMethod: 'EMAIL_PASSWORD',
        reason: 'IDENTITY_NOT_FOUND',
      });
      throw new AuthServiceError('INVALID_CREDENTIALS', 'Invalid email or password', 401);
    }

    const sessionId = crypto.randomUUID();
    const familyId = crypto.randomUUID();
    const refreshPair = this.tokenService.generateRefreshToken();
    const ipAddress = normalizeIpAddress(meta.ipAddress);

    type LoginTxOutcome =
      | {
          ok: true;
          user: { id: string; email: string; fullName: string };
          organization: { id: string; name: string; slug: string };
          roles: string[];
          permissions: string[];
        }
      | { ok: false; internalReason: string };

    const txOutcome: LoginTxOutcome = await this.runInTenantTx(
      lookup.organizationId,
      async (client) => {
        const credRes = await client.query<{
          cred_id: string;
          password_hash: string;
          failed_attempts: number;
          locked_until: Date | null;
          user_active: boolean;
          email_verified_at: Date | null;
          user_email: string;
          full_name: string;
          org_active: boolean;
          org_name: string;
          org_slug: string;
        }>(
          `SELECT c.id AS cred_id,
                  c.password_hash,
                  c.failed_attempts,
                  c.locked_until,
                  u.is_active AS user_active,
                  u.email_verified_at,
                  u.email AS user_email,
                  u.full_name,
                  o.is_active AS org_active,
                  o.name AS org_name,
                  o.slug AS org_slug
           FROM user_password_credentials c
           JOIN users u ON c.organization_id = u.organization_id AND c.user_id = u.id
           JOIN organizations o ON c.organization_id = o.id
           WHERE c.organization_id = $1 AND c.user_id = $2
           FOR UPDATE OF c;`,
          [lookup.organizationId, lookup.userId]
        );

        if (credRes.rows.length === 0) {
          await this.runDummyPasswordCheck(input.password);
          return { ok: false, internalReason: 'CREDENTIALS_MISSING' };
        }

        const row = credRes.rows[0];

        if (row.locked_until && new Date(row.locked_until).getTime() > Date.now()) {
          await this.runDummyPasswordCheck(input.password);
          await AuditService.recordAuditEvent(client, {
            organizationId: lookup.organizationId,
            entityName: 'user_password_credentials',
            entityId: row.cred_id,
            action: 'STATUS_CHANGE',
            actorId: lookup.userId,
            correlationId: meta.correlationId,
            reasonForChange: 'Login blocked while account lockout window is active',
            ipAddress: ipAddress ?? undefined,
          });
          return { ok: false, internalReason: 'ACCOUNT_LOCKED' };
        }

        const passwordMatches = await this.passwordService.verifyPassword(
          row.password_hash,
          input.password
        );

        if (!passwordMatches) {
          const nextFailedAttempts = row.failed_attempts + 1;
          let lockedUntil: Date | null = null;
          if (nextFailedAttempts >= this.authConfig.lockout.maxFailedAttempts) {
            const exponent = Math.min(
              nextFailedAttempts - this.authConfig.lockout.maxFailedAttempts,
              6
            );
            const lockoutMinutes = Math.min(
              this.authConfig.lockout.maxLockoutMinutes,
              this.authConfig.lockout.baseLockoutMinutes * Math.pow(2, exponent)
            );
            lockedUntil = new Date(Date.now() + lockoutMinutes * 60 * 1000);
          }

          await client.query(
            `UPDATE user_password_credentials
             SET failed_attempts = $3,
                 locked_until = $4,
                 updated_at = CURRENT_TIMESTAMP
             WHERE organization_id = $1 AND id = $2;`,
            [lookup.organizationId, row.cred_id, nextFailedAttempts, lockedUntil]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: lookup.organizationId,
            entityName: 'user_password_credentials',
            entityId: row.cred_id,
            action: 'UPDATE',
            actorId: lookup.userId,
            correlationId: meta.correlationId,
            reasonForChange: lockedUntil
              ? `Failed password attempt #${nextFailedAttempts}; progressive lockout applied`
              : `Failed password attempt #${nextFailedAttempts}`,
            afterState: {
              failedAttempts: nextFailedAttempts,
              locked: lockedUntil !== null,
            },
            ipAddress: ipAddress ?? undefined,
          });

          return {
            ok: false,
            internalReason: lockedUntil ? 'INVALID_PASSWORD_LOCKOUT_TRIGGERED' : 'INVALID_PASSWORD',
          };
        }

        if (!row.org_active || !row.user_active) {
          await AuditService.recordAuditEvent(client, {
            organizationId: lookup.organizationId,
            entityName: 'users',
            entityId: lookup.userId,
            action: 'STATUS_CHANGE',
            actorId: lookup.userId,
            correlationId: meta.correlationId,
            reasonForChange: 'Login rejected due to inactive organization or user status',
            ipAddress: ipAddress ?? undefined,
          });
          return { ok: false, internalReason: 'ACCOUNT_OR_ORG_INACTIVE' };
        }

        if (!row.email_verified_at) {
          await AuditService.recordAuditEvent(client, {
            organizationId: lookup.organizationId,
            entityName: 'users',
            entityId: lookup.userId,
            action: 'STATUS_CHANGE',
            actorId: lookup.userId,
            correlationId: meta.correlationId,
            reasonForChange: 'Login rejected because email verification is incomplete',
            ipAddress: ipAddress ?? undefined,
          });
          return { ok: false, internalReason: 'EMAIL_NOT_VERIFIED' };
        }

        await client.query(
          `UPDATE user_password_credentials
           SET failed_attempts = 0,
               locked_until = NULL,
               updated_at = CURRENT_TIMESTAMP
           WHERE organization_id = $1 AND id = $2;`,
          [lookup.organizationId, row.cred_id]
        );

        await client.query(
          `UPDATE users
           SET last_login_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE organization_id = $1 AND id = $2;`,
          [lookup.organizationId, lookup.userId]
        );

        await client.query(
          `INSERT INTO refresh_sessions (
             id, organization_id, user_id, family_id, token_hash,
             auth_method, user_agent, ip_address, expires_at
           ) VALUES ($1, $2, $3, $4, $5, 'EMAIL_PASSWORD', $6, $7, $8);`,
          [
            sessionId,
            lookup.organizationId,
            lookup.userId,
            familyId,
            refreshPair.tokenHash,
            meta.userAgent || null,
            ipAddress,
            refreshPair.expiresAt,
          ]
        );

        const rolesRes = await client.query<{ code: string }>(
          `SELECT DISTINCT r.code
           FROM user_roles ur
           JOIN roles r ON ur.organization_id = r.organization_id AND ur.role_id = r.id
           WHERE ur.organization_id = $1 AND ur.user_id = $2
           ORDER BY r.code ASC;`,
          [lookup.organizationId, lookup.userId]
        );

        const permsRes = await client.query<{ code: string }>(
          `SELECT DISTINCT p.code
           FROM user_roles ur
           JOIN role_permissions rp ON ur.organization_id = rp.organization_id AND ur.role_id = rp.role_id
           JOIN permissions p ON rp.permission_id = p.id
           WHERE ur.organization_id = $1 AND ur.user_id = $2
           ORDER BY p.code ASC;`,
          [lookup.organizationId, lookup.userId]
        );

        await AuditService.recordAuditEvent(client, {
          organizationId: lookup.organizationId,
          entityName: 'refresh_sessions',
          entityId: sessionId,
          action: 'INSERT',
          actorId: lookup.userId,
          correlationId: meta.correlationId,
          reasonForChange: 'User authenticated via Email + Password and established refresh session',
          afterState: {
            authMethod: 'EMAIL_PASSWORD',
            sessionId,
            familyId,
          },
          ipAddress: ipAddress ?? undefined,
        });

        return {
          ok: true,
          user: {
            id: lookup.userId,
            email: row.user_email,
            fullName: row.full_name,
          },
          organization: {
            id: lookup.organizationId,
            name: row.org_name,
            slug: row.org_slug,
          },
          roles: rolesRes.rows.map((r) => r.code),
          permissions: permsRes.rows.map((p) => p.code),
        };
      }
    );

    if (!txOutcome.ok) {
      this.emitSecurityLog(meta, {
        eventType: 'AUTH_LOGIN_FAILED',
        outcome: 'FAILURE',
        authMethod: 'EMAIL_PASSWORD',
        organizationId: lookup.organizationId,
        actorId: lookup.userId,
        reason: txOutcome.internalReason,
      });
      throw new AuthServiceError('INVALID_CREDENTIALS', 'Invalid email or password', 401);
    }

    const authContext = AuthContextService.validateAuthContext(
      AuthContextService.normalizeContext({
        actorId: txOutcome.user.id,
        organizationId: txOutcome.organization.id,
        roles: txOutcome.roles,
        permissions: txOutcome.permissions,
        authMethod: 'EMAIL_PASSWORD',
        authenticatedAt: new Date(),
        sessionId,
      })
    );

    const issuedJwt = await this.tokenService.signAccessToken({
      actorId: authContext.actorId,
      organizationId: authContext.organizationId,
      authMethod: 'EMAIL_PASSWORD',
      sessionId,
    });

    this.emitSecurityLog(meta, {
      eventType: 'AUTH_LOGIN_SUCCEEDED',
      outcome: 'SUCCESS',
      authMethod: 'EMAIL_PASSWORD',
      organizationId: authContext.organizationId,
      actorId: authContext.actorId,
    });

    return {
      accessToken: issuedJwt.token,
      tokenType: 'Bearer',
      expiresIn: this.authConfig.accessTokenTtlSeconds,
      refreshToken: refreshPair.rawToken,
      refreshExpiresAt: refreshPair.expiresAt,
      authContext,
      user: {
        id: txOutcome.user.id,
        email: txOutcome.user.email,
        fullName: txOutcome.user.fullName,
        roles: authContext.roles,
        permissions: authContext.permissions,
      },
      organization: txOutcome.organization,
    };
  }

  /**
   * Atomically rotates a refresh token using FOR UPDATE row locking.
   * Reuse of an already rotated or revoked token revokes the entire session family.
   */
  public async refreshSession(
    rawRefreshToken: string,
    meta: RequestClientMeta = {}
  ): Promise<RefreshedSessionResult> {
    if (!rawRefreshToken || rawRefreshToken.trim().length === 0) {
      throw new AuthServiceError('INVALID_TOKEN', 'Refresh token is required', 401);
    }

    const lookup = await this.authContextService.lookupRefreshSession(rawRefreshToken);
    if (!lookup) {
      throw new AuthServiceError('INVALID_TOKEN', 'Invalid refresh session', 401);
    }

    const newSessionId = crypto.randomUUID();
    const nextRefresh = this.tokenService.generateRefreshToken();
    const ipAddress = normalizeIpAddress(meta.ipAddress);

    type RefreshTxOutcome =
      | {
          ok: true;
          organizationId: string;
          userId: string;
          sessionId: string;
          authMethod: AuthMethod;
        }
      | {
          ok: false;
          reason: 'NOT_FOUND' | 'REUSE_DETECTED' | 'EXPIRED_OR_INACTIVE';
        };

    const txOutcome: RefreshTxOutcome = await this.runInTenantTx(
      lookup.organizationId,
      async (client) => {
        const sessRes = await client.query<{
          id: string;
          family_id: string;
          user_id: string;
          auth_method: AuthMethod;
          expires_at: Date;
          used_at: Date | null;
          revoked_at: Date | null;
          user_active: boolean;
          org_active: boolean;
        }>(
          `SELECT s.id, s.family_id, s.user_id, s.auth_method, s.expires_at,
                  s.used_at, s.revoked_at,
                  u.is_active AS user_active,
                  o.is_active AS org_active
           FROM refresh_sessions s
           JOIN users u ON s.organization_id = u.organization_id AND s.user_id = u.id
           JOIN organizations o ON s.organization_id = o.id
           WHERE s.organization_id = $1 AND s.id = $2
           FOR UPDATE OF s;`,
          [lookup.organizationId, lookup.sessionId]
        );

        if (sessRes.rows.length === 0) {
          return { ok: false, reason: 'NOT_FOUND' };
        }

        const session = sessRes.rows[0];

        if (session.used_at !== null || session.revoked_at !== null) {
          await client.query(
            `UPDATE refresh_sessions
             SET revoked_at = COALESCE(revoked_at, CURRENT_TIMESTAMP),
                 revoke_reason = COALESCE(revoke_reason, 'TOKEN_REUSE_DETECTED')
             WHERE organization_id = $1 AND family_id = $2 AND revoked_at IS NULL;`,
            [lookup.organizationId, session.family_id]
          );

          await AuditService.recordAuditEvent(client, {
            organizationId: lookup.organizationId,
            entityName: 'refresh_sessions',
            entityId: session.id,
            action: 'STATUS_CHANGE',
            actorId: session.user_id,
            correlationId: meta.correlationId,
            reasonForChange: 'Refresh token reuse detected; revoked entire session family',
            afterState: { familyId: session.family_id, reuseDetected: true },
            ipAddress: ipAddress ?? undefined,
          });

          return { ok: false, reason: 'REUSE_DETECTED' };
        }

        if (
          this.tokenService.isTokenExpired(session.expires_at) ||
          !session.user_active ||
          !session.org_active
        ) {
          await client.query(
            `UPDATE refresh_sessions
             SET revoked_at = CURRENT_TIMESTAMP,
                 revoke_reason = 'EXPIRED_OR_INACTIVE'
             WHERE organization_id = $1 AND id = $2 AND revoked_at IS NULL;`,
            [lookup.organizationId, session.id]
          );
          return { ok: false, reason: 'EXPIRED_OR_INACTIVE' };
        }

        await client.query(
          `UPDATE refresh_sessions
           SET used_at = CURRENT_TIMESTAMP,
               revoked_at = CURRENT_TIMESTAMP,
               revoke_reason = 'ROTATED'
           WHERE organization_id = $1 AND id = $2;`,
          [lookup.organizationId, session.id]
        );

        await client.query(
          `INSERT INTO refresh_sessions (
             id, organization_id, user_id, family_id, token_hash,
             auth_method, user_agent, ip_address, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9);`,
          [
            newSessionId,
            lookup.organizationId,
            session.user_id,
            session.family_id,
            nextRefresh.tokenHash,
            session.auth_method,
            meta.userAgent || null,
            ipAddress,
            nextRefresh.expiresAt,
          ]
        );

        await AuditService.recordAuditEvent(client, {
          organizationId: lookup.organizationId,
          entityName: 'refresh_sessions',
          entityId: newSessionId,
          action: 'INSERT',
          actorId: session.user_id,
          correlationId: meta.correlationId,
          reasonForChange: 'Refresh token rotated within session family',
          afterState: {
            previousSessionId: session.id,
            newSessionId,
            familyId: session.family_id,
          },
          ipAddress: ipAddress ?? undefined,
        });

        return {
          ok: true,
          organizationId: lookup.organizationId,
          userId: session.user_id,
          sessionId: newSessionId,
          authMethod: session.auth_method,
        };
      }
    );

    if (!txOutcome.ok) {
      this.emitSecurityLog(meta, {
        eventType:
          txOutcome.reason === 'REUSE_DETECTED'
            ? 'AUTH_REFRESH_REUSE_DETECTED'
            : 'AUTH_REFRESH_REJECTED',
        outcome: 'REJECTED',
        organizationId: lookup.organizationId,
        actorId: lookup.userId,
        reason: txOutcome.reason,
      });
      throw new AuthServiceError('INVALID_TOKEN', 'Refresh session is invalid or expired', 401);
    }

    const issuedJwt = await this.tokenService.signAccessToken({
      actorId: txOutcome.userId,
      organizationId: txOutcome.organizationId,
      authMethod: txOutcome.authMethod,
      sessionId: txOutcome.sessionId,
    });

    this.emitSecurityLog(meta, {
      eventType: 'AUTH_REFRESH_ROTATED',
      outcome: 'SUCCESS',
      authMethod: txOutcome.authMethod,
      organizationId: txOutcome.organizationId,
      actorId: txOutcome.userId,
    });

    return {
      accessToken: issuedJwt.token,
      tokenType: 'Bearer',
      expiresIn: this.authConfig.accessTokenTtlSeconds,
      refreshToken: nextRefresh.rawToken,
      refreshExpiresAt: nextRefresh.expiresAt,
    };
  }

  /**
   * Idempotently revokes the refresh session associated with the presented refresh token.
   */
  public async logout(
    rawRefreshToken: string | undefined,
    meta: RequestClientMeta = {}
  ): Promise<{ loggedOut: true }> {
    if (!rawRefreshToken || rawRefreshToken.trim().length === 0) {
      return { loggedOut: true };
    }

    const lookup = await this.authContextService.lookupRefreshSession(rawRefreshToken);
    if (!lookup) {
      return { loggedOut: true };
    }

    const ipAddress = normalizeIpAddress(meta.ipAddress);

    await this.runInTenantTx(lookup.organizationId, async (client) => {
      const updateRes = await client.query<{ id: string }>(
        `UPDATE refresh_sessions
         SET revoked_at = CURRENT_TIMESTAMP,
             revoke_reason = 'USER_LOGOUT'
         WHERE organization_id = $1 AND id = $2 AND revoked_at IS NULL
         RETURNING id;`,
        [lookup.organizationId, lookup.sessionId]
      );

      if (updateRes.rows.length > 0) {
        await AuditService.recordAuditEvent(client, {
          organizationId: lookup.organizationId,
          entityName: 'refresh_sessions',
          entityId: lookup.sessionId,
          action: 'STATUS_CHANGE',
          actorId: lookup.userId,
          correlationId: meta.correlationId,
          reasonForChange: 'User logged out current session',
          ipAddress: ipAddress ?? undefined,
        });
      }
    });

    this.emitSecurityLog(meta, {
      eventType: 'AUTH_LOGOUT',
      outcome: 'SUCCESS',
      organizationId: lookup.organizationId,
      actorId: lookup.userId,
    });

    return { loggedOut: true };
  }

  /**
   * Revokes all active refresh sessions for the authenticated actor strictly within their tenant.
   * When sessionId is bound on the access token, enforces that the calling session has not already been revoked.
   */
  public async logoutAll(
    organizationId: string,
    actorId: string,
    meta: RequestClientMeta = {},
    callingSessionId?: string
  ): Promise<{ loggedOutAll: true; revokedCount: number }> {
    if (!isValidUuid(organizationId) || !isValidUuid(actorId)) {
      throw new AuthServiceError('UNAUTHORIZED', 'Authenticated actor context is required', 401);
    }
    if (callingSessionId !== undefined && !isValidUuid(callingSessionId)) {
      throw new AuthServiceError('INVALID_TOKEN', 'Invalid session identifier in access token', 401);
    }

    const ipAddress = normalizeIpAddress(meta.ipAddress);

    const txResult = await this.runInTenantTx(organizationId, async (client) => {
      if (callingSessionId) {
        const sessCheck = await client.query<{ revoked_at: Date | null; expires_at: Date }>(
          `SELECT s.revoked_at, s.expires_at
           FROM refresh_sessions s
           JOIN users u ON s.organization_id = u.organization_id AND s.user_id = u.id
           JOIN organizations o ON s.organization_id = o.id
           WHERE s.organization_id = $1
             AND s.id = $2
             AND s.user_id = $3
             AND u.is_active = TRUE
             AND o.is_active = TRUE
           LIMIT 1;`,
          [organizationId, callingSessionId, actorId]
        );
        if (
          sessCheck.rows.length === 0 ||
          sessCheck.rows[0].revoked_at !== null ||
          this.tokenService.isTokenExpired(sessCheck.rows[0].expires_at)
        ) {
          return { validSession: false as const, revokedCount: 0 };
        }
      }

      const res = await client.query<{ id: string }>(
        `UPDATE refresh_sessions
         SET revoked_at = CURRENT_TIMESTAMP,
             revoke_reason = 'USER_LOGOUT_ALL'
         WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL
         RETURNING id;`,
        [organizationId, actorId]
      );

      const count = res.rows.length;
      if (count > 0) {
        await AuditService.recordAuditEvent(client, {
          organizationId,
          entityName: 'users',
          entityId: actorId,
          action: 'STATUS_CHANGE',
          actorId,
          correlationId: meta.correlationId,
          reasonForChange: `User revoked all active sessions (${count} sessions)`,
          afterState: { revokedSessionsCount: count },
          ipAddress: ipAddress ?? undefined,
        });
      }
      return { validSession: true as const, revokedCount: count };
    });

    if (!txResult.validSession) {
      throw new AuthServiceError('INVALID_TOKEN', 'Calling session is revoked or expired', 401);
    }

    const revokedCount = txResult.revokedCount;

    this.emitSecurityLog(meta, {
      eventType: 'AUTH_LOGOUT_ALL',
      outcome: 'SUCCESS',
      organizationId,
      actorId,
      metadata: { revokedCount },
    });

    return { loggedOutAll: true, revokedCount };
  }

  /**
   * Generates a single-use hashed PASSWORD_RESET token and sends it through EmailProvider
   * after DB commit while returning a generic response regardless of whether the email exists.
   */
  public async forgotPassword(
    rawEmail: string,
    meta: RequestClientMeta = {}
  ): Promise<GenericResetRequestResponse> {
    const email = normalizeEmail(rawEmail);
    const lookup = await this.authContextService.lookupUserByEmail(email);

    if (!lookup || !lookup.isActive) {
      return {
        status: 'RESET_REQUEST_ACCEPTED',
        message: GENERIC_FORGOT_PASSWORD_MESSAGE,
      };
    }

    const resetToken = this.tokenService.generateActionToken(this.authConfig.resetTokenTtlSeconds);
    const ipAddress = normalizeIpAddress(meta.ipAddress);

    const recipientName = await this.runInTenantTx(lookup.organizationId, async (client) => {
      const userRes = await client.query<{ full_name: string }>(
        `SELECT full_name
         FROM users
         WHERE organization_id = $1 AND id = $2 AND is_active = TRUE
         LIMIT 1;`,
        [lookup.organizationId, lookup.userId]
      );

      if (userRes.rows.length === 0) {
        return null;
      }

      await client.query(
        `UPDATE auth_action_tokens
         SET consumed_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1
           AND user_id = $2
           AND token_type = 'PASSWORD_RESET'
           AND consumed_at IS NULL;`,
        [lookup.organizationId, lookup.userId]
      );

      await client.query(
        `INSERT INTO auth_action_tokens (
           organization_id, user_id, token_type, token_hash, expires_at
         ) VALUES ($1, $2, 'PASSWORD_RESET', $3, $4);`,
        [lookup.organizationId, lookup.userId, resetToken.tokenHash, resetToken.expiresAt]
      );

      await AuditService.recordAuditEvent(client, {
        organizationId: lookup.organizationId,
        entityName: 'auth_action_tokens',
        entityId: lookup.userId,
        action: 'INSERT',
        actorId: lookup.userId,
        correlationId: meta.correlationId,
        reasonForChange: 'Password reset token requested and issued',
        ipAddress: ipAddress ?? undefined,
      });

      const baseUrl = this.authConfig.email.frontendBaseUrl.replace(/\/+$/, '');
      const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(resetToken.rawToken)}`;
      const expiresInMinutes = Math.max(1, Math.floor(this.authConfig.resetTokenTtlSeconds / 60));

      if (this.emailOutboxService) {
        const outboxKey =
          meta.idempotencyKey || `password-reset:${resetToken.tokenHash.slice(0, 32)}`;
        await this.emailOutboxService.enqueueInTransaction(client, {
          organizationId: lookup.organizationId,
          userId: lookup.userId,
          templateType: 'PASSWORD_RESET',
          recipientEmail: email,
          idempotencyKey: outboxKey,
          payload: {
            actionUrl: resetUrl,
            recipientName: userRes.rows[0].full_name,
            expiresInMinutes,
            correlationId: meta.correlationId,
          },
        });
      }

      return {
        recipientName: userRes.rows[0].full_name,
        resetUrl,
        expiresInMinutes,
      };
    });

    if (recipientName !== null) {
      if (this.emailOutboxService) {
        this.emailOutboxService.kick(lookup.organizationId);
      } else {
        try {
          await this.emailProvider.sendPasswordResetEmail({
            to: email,
            recipientName: recipientName.recipientName,
            resetUrl: recipientName.resetUrl,
            expiresInMinutes: recipientName.expiresInMinutes,
            correlationId: meta.correlationId,
          });
        } catch {
          throw new AuthServiceError(
            'EMAIL_DELIVERY_FAILED',
            'Password reset email could not be delivered. Please retry shortly.',
            503
          );
        }
      }
    }

    this.emitSecurityLog(meta, {
      eventType: 'AUTH_FORGOT_PASSWORD_REQUESTED',
      outcome: 'SUCCESS',
      authMethod: 'EMAIL_PASSWORD',
      organizationId: lookup.organizationId,
      actorId: lookup.userId,
    });

    return {
      status: 'RESET_REQUEST_ACCEPTED',
      message: GENERIC_FORGOT_PASSWORD_MESSAGE,
    };
  }

  /**
   * Validates password policy, consumes single-use PASSWORD_RESET token atomically,
   * updates Argon2id hash, revokes all active refresh sessions, and logs an audit event.
   */
  public async resetPassword(
    input: { token: string; newPassword: string },
    meta: RequestClientMeta = {}
  ): Promise<{ passwordReset: true }> {
    PasswordService.validatePasswordPolicy(input.newPassword);

    const lookup = await this.authContextService.lookupActionToken('PASSWORD_RESET', input.token);
    if (!lookup) {
      throw new AuthServiceError('INVALID_TOKEN', 'Password reset token is invalid or expired', 400);
    }

    const tokenHash = this.tokenService.hashToken(input.token);
    const newPasswordHash = await this.passwordService.hashPassword(input.newPassword);
    const ipAddress = normalizeIpAddress(meta.ipAddress);

    const outcome = await this.runInTenantTx(lookup.organizationId, async (client) => {
      const activeCheckRes = await client.query<{ user_active: boolean; org_active: boolean }>(
        `SELECT u.is_active AS user_active, o.is_active AS org_active
         FROM users u
         JOIN organizations o ON u.organization_id = o.id
         WHERE u.organization_id = $1 AND u.id = $2
         FOR UPDATE OF u;`,
        [lookup.organizationId, lookup.userId]
      );
      if (
        activeCheckRes.rows.length === 0 ||
        !activeCheckRes.rows[0].user_active ||
        !activeCheckRes.rows[0].org_active
      ) {
        return 'INVALID' as const;
      }

      const tokenRes = await client.query<{
        id: string;
        expires_at: Date;
        consumed_at: Date | null;
      }>(
        `SELECT id, expires_at, consumed_at
         FROM auth_action_tokens
         WHERE organization_id = $1
           AND user_id = $2
           AND token_type = 'PASSWORD_RESET'
           AND token_hash = $3
         FOR UPDATE;`,
        [lookup.organizationId, lookup.userId, tokenHash]
      );

      if (tokenRes.rows.length === 0) {
        return 'INVALID' as const;
      }

      const row = tokenRes.rows[0];
      if (row.consumed_at !== null || this.tokenService.isTokenExpired(row.expires_at)) {
        return 'INVALID' as const;
      }

      const consumeRes = await client.query(
        `UPDATE auth_action_tokens
         SET consumed_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1 AND id = $2 AND consumed_at IS NULL
         RETURNING id;`,
        [lookup.organizationId, row.id]
      );
      if (consumeRes.rows.length === 0) {
        return 'INVALID' as const;
      }

      // Invalidate any other outstanding unused password reset tokens for this user
      await client.query(
        `UPDATE auth_action_tokens
         SET consumed_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1
           AND user_id = $2
           AND token_type = 'PASSWORD_RESET'
           AND consumed_at IS NULL;`,
        [lookup.organizationId, lookup.userId]
      );

      await client.query(
        `UPDATE user_password_credentials
         SET password_hash = $3,
             failed_attempts = 0,
             locked_until = NULL,
             password_updated_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1 AND user_id = $2;`,
        [lookup.organizationId, lookup.userId, newPasswordHash]
      );

      await client.query(
        `UPDATE refresh_sessions
         SET revoked_at = CURRENT_TIMESTAMP,
             revoke_reason = 'PASSWORD_RESET'
         WHERE organization_id = $1 AND user_id = $2 AND revoked_at IS NULL;`,
        [lookup.organizationId, lookup.userId]
      );

      if (this.emailOutboxService) {
        const userInfoRes = await client.query<{ email: string; full_name: string }>(
          `SELECT email, full_name FROM users WHERE organization_id = $1 AND id = $2 LIMIT 1;`,
          [lookup.organizationId, lookup.userId]
        );
        if (userInfoRes.rows.length > 0) {
          await this.emailOutboxService.enqueueInTransaction(client, {
            organizationId: lookup.organizationId,
            userId: lookup.userId,
            templateType: 'PASSWORD_RESET_NOTIFICATION',
            recipientEmail: userInfoRes.rows[0].email,
            idempotencyKey: `password-reset-notify:${row.id}`,
            payload: {
              recipientName: userInfoRes.rows[0].full_name,
              occurredAt: new Date().toISOString(),
              correlationId: meta.correlationId,
            },
          });
        }
      }

      await AuditService.recordAuditEvent(client, {
        organizationId: lookup.organizationId,
        entityName: 'user_password_credentials',
        entityId: lookup.userId,
        action: 'UPDATE',
        actorId: lookup.userId,
        correlationId: meta.correlationId,
        reasonForChange: 'Password updated via reset token and all active sessions revoked',
        afterState: { sessionsRevoked: true },
        ipAddress: ipAddress ?? undefined,
      });

      return 'RESET' as const;
    });

    if (outcome !== 'RESET') {
      throw new AuthServiceError('INVALID_TOKEN', 'Password reset token is invalid or expired', 400);
    }

    if (this.emailOutboxService) {
      this.emailOutboxService.kick(lookup.organizationId);
    }

      this.emitSecurityLog(meta, {
        eventType: 'AUTH_PASSWORD_RESET_COMPLETED',
        outcome: 'SUCCESS',
        authMethod: 'EMAIL_PASSWORD',
        organizationId: lookup.organizationId,
        actorId: lookup.userId,
      });

    return { passwordReset: true };
  }

  /**
   * Changes the authenticated user's password after verifying their current
   * password via Argon2id, enforces password policy, revokes all active
   * refresh sessions, and records a Part 11 audit event.
   */
  public async changePassword(
    organizationId: string,
    userId: string,
    input: { currentPassword: string; newPassword: string; sessionId?: string },
    meta: RequestClientMeta = {}
  ): Promise<{ passwordChanged: true; sessionsRevoked: number }> {
    if (!isValidUuid(organizationId) || !isValidUuid(userId)) {
      throw new AuthServiceError('UNAUTHORIZED', 'Invalid authentication context', 401);
    }

    if (input.currentPassword === input.newPassword) {
      throw new AuthServiceError(
        'WEAK_PASSWORD',
        'New password must be different from the current password',
        400
      );
    }

    PasswordService.validatePasswordPolicy(input.newPassword);

    const ipAddress = normalizeIpAddress(meta.ipAddress);

    const sessionsRevoked = await this.runInTenantTx(organizationId, async (client) => {
      const credRes = await client.query<{
        id: string;
        password_hash: string;
        user_active: boolean;
        org_active: boolean;
      }>(
        `SELECT c.id, c.password_hash, u.is_active AS user_active, o.is_active AS org_active
         FROM user_password_credentials c
         JOIN users u ON c.organization_id = u.organization_id AND c.user_id = u.id
         JOIN organizations o ON c.organization_id = o.id
         WHERE c.organization_id = $1 AND c.user_id = $2
         FOR UPDATE OF c, u;`,
        [organizationId, userId]
      );

      if (credRes.rows.length === 0 || !credRes.rows[0].user_active || !credRes.rows[0].org_active) {
        throw new AuthServiceError('USER_INACTIVE', 'Account or organization is inactive', 403);
      }

      if (input.sessionId) {
        const sessRes = await client.query<{ id: string }>(
          `SELECT id
           FROM refresh_sessions
           WHERE organization_id = $1
             AND user_id = $2
             AND id = $3
             AND revoked_at IS NULL
             AND used_at IS NULL
             AND expires_at > CURRENT_TIMESTAMP
           LIMIT 1;`,
          [organizationId, userId, input.sessionId]
        );
        if (sessRes.rows.length === 0) {
          throw new AuthServiceError('INVALID_TOKEN', 'Authentication session is revoked or expired', 401);
        }
      }

      const validCurrent = await this.passwordService.verifyPassword(
        credRes.rows[0].password_hash,
        input.currentPassword
      );
      if (!validCurrent) {
        throw new AuthServiceError('INVALID_CREDENTIALS', 'Current password is incorrect', 401);
      }

      const newHash = await this.passwordService.hashPassword(input.newPassword);

      await client.query(
        `UPDATE user_password_credentials
         SET password_hash = $3,
             password_updated_at = CURRENT_TIMESTAMP,
             must_rotate_password = FALSE,
             failed_login_attempts = 0,
             locked_until = NULL,
             updated_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1 AND user_id = $2;`,
        [organizationId, userId, newHash]
      );

      await client.query(
        `UPDATE auth_action_tokens
         SET consumed_at = CURRENT_TIMESTAMP
         WHERE organization_id = $1
           AND user_id = $2
           AND token_type = 'PASSWORD_RESET'
           AND consumed_at IS NULL;`,
        [organizationId, userId]
      );

      const revokeRes = await client.query(
        `UPDATE refresh_sessions
         SET revoked_at = CURRENT_TIMESTAMP,
             revoked_reason = 'PASSWORD_CHANGED'
         WHERE organization_id = $1
           AND user_id = $2
           AND revoked_at IS NULL;`,
        [organizationId, userId]
      );

      await AuditService.recordAuditEvent(client, {
        organizationId,
        entityName: 'user_password_credentials',
        entityId: userId,
        action: 'UPDATE',
        actorId: userId,
        correlationId: meta.correlationId,
        reasonForChange: 'Authenticated user changed password and revoked active sessions',
        afterState: { sessionsRevoked: revokeRes.rowCount || 0 },
        ipAddress: ipAddress ?? undefined,
      });

      return revokeRes.rowCount || 0;
    });

    this.emitSecurityLog(meta, {
      eventType: 'AUTH_PASSWORD_CHANGED',
      outcome: 'SUCCESS',
      authMethod: 'EMAIL_PASSWORD',
      organizationId,
      actorId: userId,
    });

    return { passwordChanged: true, sessionsRevoked };
  }
}

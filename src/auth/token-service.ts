import crypto from 'crypto';
import { SignJWT, jwtVerify, errors as joseErrors } from 'jose';
import { AuthMethod, AuthServiceError } from './types';
import {
  GeneratedTokenPair,
  generateTokenPair,
  hashTokenSha256,
  isValidUuid,
} from './security-utils';

export interface TokenServiceOptions {
  jwtSecret: string;
  jwtIssuer: string;
  jwtAudience: string;
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
}

export interface IssueAccessTokenInput {
  actorId: string;
  organizationId: string;
  authMethod: AuthMethod;
  sessionId?: string;
  jti?: string;
  ttlSecondsOverride?: number;
}

export interface IssuedAccessToken {
  token: string;
  jti: string;
  expiresAt: Date;
}

export interface AccessTokenClaims {
  sub: string;
  orgId: string;
  authMethod: AuthMethod;
  sid?: string;
  jti: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
}

export interface GeneratedOpaqueToken extends GeneratedTokenPair {
  expiresAt: Date;
}

const VALID_AUTH_METHODS = new Set<AuthMethod>(['FORGE', 'ATLASSIAN_3LO', 'EMAIL_PASSWORD']);

export class TokenService {
  private readonly secretKey: Uint8Array;
  private readonly jwtIssuer: string;
  private readonly jwtAudience: string;
  private readonly accessTokenTtlSeconds: number;
  private readonly refreshTokenTtlSeconds: number;

  constructor(options: TokenServiceOptions) {
    if (typeof options.jwtSecret !== 'string' || options.jwtSecret.trim().length < 32) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'TokenService requires a JWT signing secret of at least 32 characters',
        500
      );
    }
    if (!options.jwtIssuer || !options.jwtAudience) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'TokenService requires non-empty jwtIssuer and jwtAudience',
        500
      );
    }

    this.secretKey = new TextEncoder().encode(options.jwtSecret);
    this.jwtIssuer = options.jwtIssuer;
    this.jwtAudience = options.jwtAudience;
    this.accessTokenTtlSeconds = options.accessTokenTtlSeconds;
    this.refreshTokenTtlSeconds = options.refreshTokenTtlSeconds;
  }

  public async signAccessToken(input: IssueAccessTokenInput): Promise<IssuedAccessToken> {
    if (!isValidUuid(input.actorId) || !isValidUuid(input.organizationId)) {
      throw new AuthServiceError(
        'INVALID_AUTH_CONTEXT',
        'Access token requires valid actorId and organizationId UUIDs',
        400
      );
    }
    if (!VALID_AUTH_METHODS.has(input.authMethod)) {
      throw new AuthServiceError('INVALID_AUTH_CONTEXT', 'Unsupported authentication method', 400);
    }
    if (input.sessionId !== undefined && !isValidUuid(input.sessionId)) {
      throw new AuthServiceError('INVALID_AUTH_CONTEXT', 'Invalid sessionId UUID', 400);
    }

    const ttlSeconds = input.ttlSecondsOverride ?? this.accessTokenTtlSeconds;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new AuthServiceError('INVALID_TOKEN', 'Token TTL must be a positive integer', 400);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = nowSec + ttlSeconds;
    const jti = input.jti || crypto.randomUUID();

    const payload: Record<string, string> = {
      orgId: input.organizationId,
      authMethod: input.authMethod,
    };
    if (input.sessionId) {
      payload.sid = input.sessionId;
    }

    const token = await new SignJWT(payload)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(input.actorId)
      .setIssuer(this.jwtIssuer)
      .setAudience(this.jwtAudience)
      .setJti(jti)
      .setIssuedAt(nowSec)
      .setExpirationTime(expSec)
      .sign(this.secretKey);

    return {
      token,
      jti,
      expiresAt: new Date(expSec * 1000),
    };
  }

  public async verifyAccessToken(token: string): Promise<AccessTokenClaims> {
    if (typeof token !== 'string' || token.trim().length === 0) {
      throw new AuthServiceError('INVALID_TOKEN', 'Access token is missing or empty', 401);
    }

    try {
      const { payload } = await jwtVerify(token, this.secretKey, {
        algorithms: ['HS256'],
        issuer: this.jwtIssuer,
        audience: this.jwtAudience,
      });

      const sub = payload.sub;
      const orgId = typeof payload.orgId === 'string' ? payload.orgId : undefined;
      const authMethod =
        typeof payload.authMethod === 'string' ? (payload.authMethod as AuthMethod) : undefined;
      const sid = typeof payload.sid === 'string' ? payload.sid : undefined;
      const jti = payload.jti;
      const iat = payload.iat;
      const exp = payload.exp;

      if (
        !isValidUuid(sub) ||
        !isValidUuid(orgId) ||
        !authMethod ||
        !VALID_AUTH_METHODS.has(authMethod) ||
        typeof jti !== 'string' ||
        typeof iat !== 'number' ||
        typeof exp !== 'number'
      ) {
        throw new AuthServiceError('INVALID_TOKEN', 'Access token claims are incomplete or invalid', 401);
      }

      if (sid !== undefined && !isValidUuid(sid)) {
        throw new AuthServiceError('INVALID_TOKEN', 'Access token session claim is invalid', 401);
      }

      return {
        sub,
        orgId,
        authMethod,
        sid,
        jti,
        iss: this.jwtIssuer,
        aud: this.jwtAudience,
        iat,
        exp,
      };
    } catch (err) {
      if (err instanceof AuthServiceError) {
        throw err;
      }
      if (err instanceof joseErrors.JWTExpired) {
        throw new AuthServiceError('TOKEN_EXPIRED', 'Access token has expired', 401);
      }
      throw new AuthServiceError('INVALID_TOKEN', 'Access token signature or claim verification failed', 401);
    }
  }

  public generateRefreshToken(byteLength: number = 32): GeneratedOpaqueToken {
    const pair = generateTokenPair(byteLength);
    return {
      ...pair,
      expiresAt: new Date(Date.now() + this.refreshTokenTtlSeconds * 1000),
    };
  }

  public generateActionToken(ttlSeconds: number = 3600, byteLength: number = 32): GeneratedOpaqueToken {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new AuthServiceError('INVALID_TOKEN', 'Action token TTL must be a positive integer', 400);
    }
    const pair = generateTokenPair(byteLength);
    return {
      ...pair,
      expiresAt: new Date(Date.now() + ttlSeconds * 1000),
    };
  }

  public hashToken(rawToken: string): string {
    return hashTokenSha256(rawToken);
  }

  public isTokenExpired(expiresAt: Date | string, now: Date = new Date()): boolean {
    const expiryDate = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
    if (Number.isNaN(expiryDate.getTime())) {
      return true;
    }
    return expiryDate.getTime() <= now.getTime();
  }
}

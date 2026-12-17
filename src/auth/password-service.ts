import argon2 from 'argon2';
import { Argon2Params } from './auth-config';
import { AuthServiceError } from './types';

if (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging') {
  console.info(JSON.stringify({ event: 'ARGON2_IMPORT_SUCCESS' }));
}

const DEFAULT_ARGON2_PARAMS: Argon2Params = {
  memoryCostKiB: 19456,
  timeCost: 2,
  parallelism: 1,
};

const MAX_PASSWORD_LENGTH = 1024;
const MIN_POLICY_PASSWORD_LENGTH = 12;

export class PasswordService {
  private readonly params: Argon2Params;

  constructor(params: Partial<Argon2Params> = {}) {
    this.params = {
      memoryCostKiB: params.memoryCostKiB ?? DEFAULT_ARGON2_PARAMS.memoryCostKiB,
      timeCost: params.timeCost ?? DEFAULT_ARGON2_PARAMS.timeCost,
      parallelism: params.parallelism ?? DEFAULT_ARGON2_PARAMS.parallelism,
    };

    if (
      !Number.isInteger(this.params.memoryCostKiB) ||
      this.params.memoryCostKiB < 4096 ||
      !Number.isInteger(this.params.timeCost) ||
      this.params.timeCost < 1 ||
      !Number.isInteger(this.params.parallelism) ||
      this.params.parallelism < 1
    ) {
      throw new AuthServiceError(
        'AUTH_CONFIG_INVALID',
        'Argon2id configuration parameters are out of safe bounds',
        500
      );
    }
  }

  /**
   * Validates baseline password complexity for future user registration and password resets.
   */
  public static validatePasswordPolicy(plaintextPassword: string): void {
    if (
      typeof plaintextPassword !== 'string' ||
      plaintextPassword.length < MIN_POLICY_PASSWORD_LENGTH ||
      plaintextPassword.length > MAX_PASSWORD_LENGTH
    ) {
      throw new AuthServiceError(
        'WEAK_PASSWORD',
        `Password must be between ${MIN_POLICY_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
        400
      );
    }

    const hasUpper = /[A-Z]/.test(plaintextPassword);
    const hasLower = /[a-z]/.test(plaintextPassword);
    const hasDigit = /\d/.test(plaintextPassword);
    if (!hasUpper || !hasLower || !hasDigit) {
      throw new AuthServiceError(
        'WEAK_PASSWORD',
        'Password must include uppercase, lowercase, and numeric characters',
        400
      );
    }
  }

  /**
   * Hashes a plaintext password using Argon2id and returns a PHC-formatted hash string.
   * Never logs or exposes plaintext input or raw parameters in errors.
   */
  public async hashPassword(plaintextPassword: string): Promise<string> {
    if (
      typeof plaintextPassword !== 'string' ||
      plaintextPassword.length === 0 ||
      plaintextPassword.length > MAX_PASSWORD_LENGTH
    ) {
      throw new AuthServiceError(
        'WEAK_PASSWORD',
        'Password input must be between 1 and 1024 characters',
        400
      );
    }

    try {
      return await argon2.hash(plaintextPassword, {
        type: argon2.argon2id,
        memoryCost: this.params.memoryCostKiB,
        timeCost: this.params.timeCost,
        parallelism: this.params.parallelism,
        hashLength: 32,
      });
    } catch {
      throw new AuthServiceError(
        'PASSWORD_HASH_FAILED',
        'Unable to hash password credential safely',
        500
      );
    }
  }

  /**
   * Verifies a plaintext password against a stored Argon2id PHC hash.
   * Fail-closed: invalid inputs or malformed hashes return false without throwing secrets.
   */
  public async verifyPassword(storedHash: string, plaintextPassword: string): Promise<boolean> {
    if (
      typeof storedHash !== 'string' ||
      !storedHash.startsWith('$argon2id$') ||
      typeof plaintextPassword !== 'string' ||
      plaintextPassword.length === 0 ||
      plaintextPassword.length > MAX_PASSWORD_LENGTH
    ) {
      return false;
    }

    try {
      return await argon2.verify(storedHash, plaintextPassword);
    } catch {
      return false;
    }
  }
}

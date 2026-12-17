import crypto from 'crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { config } from '../../src/config';
import { FitJwksKeyResolver } from '../../src/middleware/fit-verifier';

export interface FitTokenClaimsInput {
  installationId: string;
  cloudId?: string;
  accountId?: string;
  expiresIn?: string;
}

export interface TestFitAuthHarness {
  fitJwksOverride: FitJwksKeyResolver;
  signFitToken: (claims: FitTokenClaimsInput) => Promise<string>;
  authHeaders: (claims: FitTokenClaimsInput) => Promise<{ authorization: string }>;
}

/**
 * Generates an ephemeral RS256 keypair and local JWKS resolver for tests.
 * Never weakens production FIT verification or enables dev header bypass.
 */
export async function createTestFitAuth(): Promise<TestFitAuthHarness> {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const kid = `fit-test-${crypto.randomBytes(6).toString('hex')}`;
  const publicJwk = await exportJWK(publicKey);
  publicJwk.kid = kid;
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';

  const fitJwksOverride = createLocalJWKSet({ keys: [publicJwk] });

  const signFitToken = async (claims: FitTokenClaimsInput): Promise<string> => {
    const payload: Record<string, unknown> = {
      app: { id: config.forgeAppId },
      installation: { id: claims.installationId },
    };
    if (claims.cloudId) {
      payload.context = { cloudId: claims.cloudId };
    }
    if (claims.accountId) {
      payload.principal = { accountId: claims.accountId };
    }

    return new SignJWT(payload)
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer('forge/invocation-token')
      .setAudience(config.forgeAppAri)
      .setIssuedAt()
      .setExpirationTime(claims.expiresIn ?? '10m')
      .sign(privateKey);
  };

  const authHeaders = async (claims: FitTokenClaimsInput): Promise<{ authorization: string }> => {
    const token = await signFitToken(claims);
    return { authorization: `Bearer ${token}` };
  };

  return {
    fitJwksOverride,
    signFitToken,
    authHeaders,
  };
}

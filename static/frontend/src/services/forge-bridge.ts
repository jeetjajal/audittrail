/**
 * AuditTrail AI — Atlassian Forge Bridge Adapter (Custom UI)
 *
 * Strictly separates Forge Custom UI bridge authentication from standalone
 * email/password JWT sessions. Never reads or sends client-spoofable
 * x-tenant-id / x-user-id headers, and never logs FIT or JWT tokens.
 */

export type AuthMode = 'FORGE' | 'STANDALONE' | 'UNAUTHENTICATED';

export interface ForgeViewContext {
  cloudId?: string;
  accountId?: string;
  installationId?: string;
  extension?: {
    issue?: { id: string; key: string };
    project?: { id: string; key: string };
  };
}

export interface ForgeBridgeProvider {
  view: {
    getContext: () => Promise<ForgeViewContext>;
  };
  invoke: <T = unknown>(functionKey: string, payload?: Record<string, unknown>) => Promise<T>;
  getInvocationToken?: () => Promise<string | undefined>;
}

export interface ForgeSessionResolution {
  mode: AuthMode;
  token?: string;
  context?: ForgeViewContext;
  backendBaseUrl?: string;
}

function getGlobalBridge(): ForgeBridgeProvider | null {
  if (typeof window === 'undefined') {
    return null;
  }
  const win = window as unknown as {
    __FORGE_BRIDGE__?: ForgeBridgeProvider;
    AP?: unknown;
  };
  if (win.__FORGE_BRIDGE__ && typeof win.__FORGE_BRIDGE__.invoke === 'function') {
    return win.__FORGE_BRIDGE__;
  }
  return null;
}

export class ForgeBridgeClient {
  public static isForgeRuntime(provider: ForgeBridgeProvider | null = getGlobalBridge()): boolean {
    if (provider) {
      return true;
    }
    if (typeof window === 'undefined') {
      return false;
    }
    return window.location.ancestorOrigins
      ? Array.from(window.location.ancestorOrigins).some((origin) =>
          origin.endsWith('.atlassian.net')
        )
      : false;
  }

  public static async resolveForgeSession(
    provider: ForgeBridgeProvider | null = getGlobalBridge()
  ): Promise<ForgeSessionResolution> {
    if (!provider) {
      return { mode: 'UNAUTHENTICATED' };
    }

    const viewContext = await provider.view.getContext();
    const resolverCtx = await provider
      .invoke<{ context?: ForgeViewContext }>('getContext', { call: 'getContext' })
      .catch(() => ({ context: undefined }));

    const mergedContext: ForgeViewContext = {
      cloudId: viewContext?.cloudId || resolverCtx?.context?.cloudId,
      accountId: viewContext?.accountId || resolverCtx?.context?.accountId,
      installationId: viewContext?.installationId || resolverCtx?.context?.installationId,
      extension: viewContext?.extension || resolverCtx?.context?.extension,
    };

    if (!mergedContext.cloudId || !mergedContext.accountId) {
      return { mode: 'UNAUTHENTICATED', context: mergedContext };
    }

    const fitToken = provider.getInvocationToken
      ? await provider.getInvocationToken()
      : undefined;

    const backendMeta = await provider
      .invoke<{ baseUrl?: string }>('getBackendBaseUrl', { call: 'getBackendBaseUrl' })
      .catch(() => ({ baseUrl: undefined }));

    return {
      mode: 'FORGE',
      token: fitToken && fitToken.trim().length > 0 ? fitToken.trim() : undefined,
      context: mergedContext,
      backendBaseUrl: backendMeta?.baseUrl,
    };
  }
}

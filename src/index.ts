/**
 * Atlassian Forge Invocation Handler & Resolver
 * Provides Custom UI bridge integration and context mapping for AuditTrail AI
 */

export interface ForgeContext {
  accountId?: string;
  cloudId?: string;
  installationId?: string;
  extension?: {
    issue?: {
      id: string;
      key: string;
    };
    project?: {
      id: string;
      key: string;
    };
  };
}

const ALLOWED_RESOLVER_CALLS = new Set(['getContext', 'getBackendBaseUrl', 'ping']);

export async function run(event: any, context: any) {
  const callName = typeof event?.payload?.call === 'string' ? event.payload.call.trim() : 'ping';
  if (!ALLOWED_RESOLVER_CALLS.has(callName)) {
    return {
      success: false,
      error: 'UNSUPPORTED_RESOLVER_CALL',
    };
  }

  const forgeCtx: ForgeContext = {
    accountId: context?.accountId,
    cloudId: context?.cloudId,
    installationId: context?.installationId,
    extension: context?.extension,
  };

  switch (callName) {
    case 'getContext':
      return {
        context: forgeCtx,
        appVersion: '2.1.0',
      };

    case 'getBackendBaseUrl': {
      const remoteUrl = process.env.REMOTE_BACKEND_URL;
      if (!remoteUrl && process.env.NODE_ENV === 'production') {
        throw new Error('REMOTE_BACKEND_URL must be configured in production');
      }
      return {
        baseUrl: remoteUrl || 'https://audittrail-backend.onrender.com',
      };
    }

    default:
      return {
        success: true,
        handled: 'ping',
        context: forgeCtx,
      };
  }
}

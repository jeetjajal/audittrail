import { FastifyRequest, FastifyReply } from 'fastify';
import { Pool, PoolClient } from 'pg';
import { config } from '../config';

export const dbPool = new Pool({
  connectionString: config.databaseUrl,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});

// Bounded in-memory tenant cache: `${installationId}::${cloudId}` -> organizationId (TTL: 60s)
const MAX_TENANT_CACHE_ENTRIES = 5000;
const TENANT_CACHE_TTL_MS = 60_000;
const tenantCache = new Map<string, { orgId: string; expiresAt: number }>();

export function clearTenantCacheForTesting(): void {
  tenantCache.clear();
}

export async function resolveTenantOrganization(
  req: FastifyRequest,
  reply: FastifyReply,
  pool: Pool = dbPool
): Promise<void> {
  if (req.tenantOrganizationId) {
    return;
  }

  const forgeCtx = req.forgeContext;
  if (!forgeCtx) {
    reply.status(401).send({ error: 'UNAUTHENTICATED' });
    return;
  }

  const cacheKey = `${forgeCtx.installationId}::${forgeCtx.cloudId ?? ''}`;
  const cached = tenantCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    req.tenantOrganizationId = cached.orgId;
    return;
  }
  if (cached) {
    tenantCache.delete(cacheKey);
  }

  // Lookup organization via narrowly scoped SECURITY DEFINER function (FORCE RLS safe)
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err) {
    req.log.error(
      { event: 'TENANT_RESOLUTION_POOL_ERROR', errName: (err as Error)?.name || 'Error', correlationId: req.correlationId },
      'Failed to acquire database connection for tenant resolution'
    );
    reply.status(503).send({
      statusCode: 503,
      error: 'TENANT_RESOLUTION_UNAVAILABLE',
      message: 'Unable to verify organization context',
    });
    return;
  }

  try {
    const result = await client.query<{ organization_id: string; is_active: boolean }>(
      `SELECT organization_id, is_active
       FROM public.fn_auth_lookup_organization_by_atlassian($1, $2);`,
      [forgeCtx.installationId, forgeCtx.cloudId ?? null]
    );

    if (result.rows.length === 0) {
      reply.status(403).send({
        statusCode: 403,
        error: 'TENANT_NOT_REGISTERED',
        message: 'This Atlassian installation has not been onboarded into AuditTrail AI',
      });
      return;
    }

    const row = result.rows[0];
    if (!row.is_active) {
      reply.status(403).send({
        statusCode: 403,
        error: 'TENANT_INACTIVE',
        message: 'This organization is inactive',
      });
      return;
    }

    const orgId = row.organization_id;
    if (tenantCache.size >= MAX_TENANT_CACHE_ENTRIES) {
      const oldestKey = tenantCache.keys().next().value;
      if (oldestKey !== undefined) {
        tenantCache.delete(oldestKey);
      }
    }
    tenantCache.set(cacheKey, { orgId, expiresAt: Date.now() + TENANT_CACHE_TTL_MS });
    req.tenantOrganizationId = orgId;
  } catch (err) {
    req.log.error(
      { event: 'TENANT_RESOLUTION_QUERY_ERROR', errName: (err as Error)?.name || 'Error', correlationId: req.correlationId },
      'Tenant resolution lookup failed'
    );
    reply.status(503).send({
      statusCode: 503,
      error: 'TENANT_RESOLUTION_UNAVAILABLE',
      message: 'Unable to verify organization context',
    });
  } finally {
    client.release();
  }
}

/**
 * Executes database operations strictly within an isolated transaction
 * with transaction-scoped RLS context (SET LOCAL). Prevents connection leak.
 * Resolves Defect AUD-11.
 */
export async function withTenantTransaction<T>(
  organizationId: string,
  callback: (client: PoolClient) => Promise<T>,
  pool: Pool = dbPool
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN;');
    // Transaction-scoped context (is_local = true) - automatically clears when COMMIT/ROLLBACK occurs
    await client.query("SELECT set_config('app.current_organization_id', $1, true);", [organizationId]);

    const result = await callback(client);

    await client.query('COMMIT;');
    return result;
  } catch (err) {
    await client.query('ROLLBACK;');
    throw err;
  } finally {
    client.release();
  }
}

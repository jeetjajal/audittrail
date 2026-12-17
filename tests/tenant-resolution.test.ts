import fs from 'fs';
import path from 'path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { buildServer } from '../src/server';
import {
  clearTenantCacheForTesting,
  dbPool,
  resolveTenantOrganization,
} from '../src/middleware/tenant-context';
import { createTestFitAuth, type TestFitAuthHarness } from './helpers/fit-test-auth';

interface SimulatedOrgRow {
  id: string;
  atlassian_installation_id: string | null;
  atlassian_cloud_id: string | null;
  is_active: boolean;
}

function createForceRlsSimulatedClient(orgs: SimulatedOrgRow[]): {
  client: PoolClient;
  queries: Array<{ sql: string; params: unknown[] }>;
} {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  let currentOrgId: string | null = null;

  const client = {
    query: jest.fn(async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      const normalized = sql.replace(/\s+/g, ' ').trim();

      if (normalized.startsWith('BEGIN') || normalized.startsWith('COMMIT') || normalized.startsWith('ROLLBACK')) {
        return { rows: [], rowCount: 0 };
      }

      if (normalized.includes("set_config('app.current_organization_id'")) {
        currentOrgId = typeof params[0] === 'string' ? params[0] : null;
        return { rows: [{ set_config: currentOrgId }], rowCount: 1 };
      }

      // Simulate FORCE RLS on public.organizations: direct SELECT without app.current_organization_id returns 0 rows
      if (/\bFROM\s+(public\.)?organizations\b/i.test(normalized) && !/fn_auth_lookup_organization_by_atlassian/i.test(normalized)) {
        const visible = orgs.filter((o) => currentOrgId !== null && o.id === currentOrgId);
        return { rows: visible, rowCount: visible.length };
      }

      // Simulate SECURITY DEFINER public.fn_auth_lookup_organization_by_atlassian($1, $2)
      if (/FROM\s+public\.fn_auth_lookup_organization_by_atlassian\s*\(\s*\$1\s*,\s*\$2\s*\)/i.test(normalized)) {
        const inst = typeof params[0] === 'string' ? params[0].trim() : '';
        const cloud = typeof params[1] === 'string' ? params[1].trim() : '';
        const pInst = inst.length > 0 ? inst : null;
        const pCloud = cloud.length > 0 ? cloud : null;

        let matches: SimulatedOrgRow[] = [];
        if (pInst && pCloud) {
          matches = orgs.filter(
            (o) => o.atlassian_installation_id === pInst && o.atlassian_cloud_id === pCloud
          );
        } else if (pInst) {
          matches = orgs.filter((o) => o.atlassian_installation_id === pInst);
        } else if (pCloud) {
          matches = orgs.filter((o) => o.atlassian_cloud_id === pCloud);
        }

        const rows = matches.slice(0, 1).map((o) => ({
          organization_id: o.id,
          is_active: o.is_active,
        }));
        return { rows, rowCount: rows.length };
      }

      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn(),
  } as unknown as PoolClient;

  return { client, queries };
}

function createMockReply() {
  const state: { statusCode: number; body: unknown } = { statusCode: 200, body: undefined };
  const reply = {
    status(code: number) {
      state.statusCode = code;
      return reply;
    },
    send(payload: unknown) {
      state.body = payload;
      return reply;
    },
  } as unknown as FastifyReply;
  return { reply, state };
}

function createMockRequest(forgeContext?: FastifyRequest['forgeContext']): FastifyRequest {
  return {
    correlationId: 'test-corr-id',
    forgeContext,
    log: {
      warn: jest.fn(),
      error: jest.fn(),
      info: jest.fn(),
    },
  } as unknown as FastifyRequest;
}

describe('Phase B2.4-3 Secure Atlassian Tenant Resolution (FORCE RLS Safe)', () => {
  const orgAId = '11111111-1111-4111-8111-111111111111';
  const orgBId = '22222222-2222-4222-8222-222222222222';
  const orgInactiveId = '33333333-3333-4333-8333-333333333333';

  const simulatedOrgs: SimulatedOrgRow[] = [
    {
      id: orgAId,
      atlassian_installation_id: 'inst-tenant-a',
      atlassian_cloud_id: 'cloud-tenant-a',
      is_active: true,
    },
    {
      id: orgBId,
      atlassian_installation_id: 'inst-tenant-b',
      atlassian_cloud_id: 'cloud-tenant-b',
      is_active: true,
    },
    {
      id: orgInactiveId,
      atlassian_installation_id: 'inst-tenant-inactive',
      atlassian_cloud_id: 'cloud-tenant-inactive',
      is_active: false,
    },
  ];

  let fitAuth: TestFitAuthHarness;
  let app: FastifyInstance;

  beforeAll(async () => {
    fitAuth = await createTestFitAuth();
    app = buildServer({ fitJwksOverride: fitAuth.fitJwksOverride });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    clearTenantCacheForTesting();
    jest.restoreAllMocks();
  });

  it('1 & 5. Valid FIT identity resolves the correct organization even when organizations has FORCE RLS enabled', async () => {
    const { client, queries } = createForceRlsSimulatedClient(simulatedOrgs);
    jest.spyOn(dbPool, 'connect').mockResolvedValue(client as never);

    const req = createMockRequest({
      installationId: 'inst-tenant-a',
      cloudId: 'cloud-tenant-a',
      appId: 'test-app',
      accountId: 'acc-a',
      isAppInvocation: false,
    });
    const { reply, state } = createMockReply();

    await resolveTenantOrganization(req, reply);

    expect(state.statusCode).toBe(200);
    expect(req.tenantOrganizationId).toBe(orgAId);
    expect(queries.some((q) => /public\.fn_auth_lookup_organization_by_atlassian/i.test(q.sql))).toBe(true);
    expect(queries.some((q) => /FROM\s+organizations\b/i.test(q.sql))).toBe(false);
  });

  it('2. Unknown FIT identity is rejected with 403 TENANT_NOT_REGISTERED', async () => {
    const { client } = createForceRlsSimulatedClient(simulatedOrgs);
    jest.spyOn(dbPool, 'connect').mockResolvedValue(client as never);

    const headers = await fitAuth.authHeaders({
      installationId: 'inst-unknown',
      cloudId: 'cloud-unknown',
      accountId: 'acc-unknown',
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/organization',
      headers,
    });

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error).toBe('TENANT_NOT_REGISTERED');
  });

  it('3. Inactive organization is rejected with 403 TENANT_INACTIVE', async () => {
    const { client } = createForceRlsSimulatedClient(simulatedOrgs);
    jest.spyOn(dbPool, 'connect').mockResolvedValue(client as never);

    const headers = await fitAuth.authHeaders({
      installationId: 'inst-tenant-inactive',
      cloudId: 'cloud-tenant-inactive',
      accountId: 'acc-inactive',
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/organization',
      headers,
    });

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).error).toBe('TENANT_INACTIVE');
  });

  it('4. Conflicting installationId/cloudId claims are rejected safely and do not reuse positive cache', async () => {
    const { client } = createForceRlsSimulatedClient(simulatedOrgs);
    jest.spyOn(dbPool, 'connect').mockResolvedValue(client as never);

    // First resolve valid Tenant A to populate cache for inst-tenant-a::cloud-tenant-a
    const validReq = createMockRequest({
      installationId: 'inst-tenant-a',
      cloudId: 'cloud-tenant-a',
      appId: 'test-app',
      isAppInvocation: true,
    });
    const validReply = createMockReply();
    await resolveTenantOrganization(validReq, validReply.reply);
    expect(validReq.tenantOrganizationId).toBe(orgAId);

    // Now send conflicting inst-tenant-a + cloud-tenant-b -> must NOT hit cache and must reject 403
    const conflictReq = createMockRequest({
      installationId: 'inst-tenant-a',
      cloudId: 'cloud-tenant-b',
      appId: 'test-app',
      isAppInvocation: true,
    });
    const conflictReply = createMockReply();
    await resolveTenantOrganization(conflictReq, conflictReply.reply);

    expect(conflictReq.tenantOrganizationId).toBeUndefined();
    expect(conflictReply.state.statusCode).toBe(403);
    expect((conflictReply.state.body as { error: string }).error).toBe('TENANT_NOT_REGISTERED');
  });

  it('6. Cross-tenant lookup resolves each tenant strictly to its own organization ID', async () => {
    const { client } = createForceRlsSimulatedClient(simulatedOrgs);
    jest.spyOn(dbPool, 'connect').mockResolvedValue(client as never);

    const reqA = createMockRequest({
      installationId: 'inst-tenant-a',
      cloudId: 'cloud-tenant-a',
      appId: 'test-app',
      isAppInvocation: true,
    });
    const reqB = createMockRequest({
      installationId: 'inst-tenant-b',
      cloudId: 'cloud-tenant-b',
      appId: 'test-app',
      isAppInvocation: true,
    });

    await resolveTenantOrganization(reqA, createMockReply().reply);
    await resolveTenantOrganization(reqB, createMockReply().reply);

    expect(reqA.tenantOrganizationId).toBe(orgAId);
    expect(reqB.tenantOrganizationId).toBe(orgBId);
    expect(reqA.tenantOrganizationId).not.toBe(reqB.tenantOrganizationId);
  });

  it('7. Migration 013 SQL & rollback enforce dedicated NOLOGIN/NOSUPERUSER/BYPASSRLS owner, temporary CREATE revocation, and safe rollback', () => {
    const migrationSql = fs.readFileSync(
      path.resolve(__dirname, '..', 'sql', '013_atlassian_tenant_lookup.sql'),
      'utf-8'
    );
    const rollbackSql = fs.readFileSync(
      path.resolve(__dirname, '..', 'sql', '013_atlassian_tenant_lookup_rollback.sql'),
      'utf-8'
    );

    // Dedicated role attributes: NOLOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, BYPASSRLS
    expect(migrationSql).toMatch(
      /CREATE ROLE audittrail_tenant_lookup_owner\s+NOLOGIN\s+NOINHERIT\s+NOSUPERUSER\s+NOCREATEDB\s+NOCREATEROLE\s+NOREPLICATION\s+BYPASSRLS;/i
    );
    expect(migrationSql).toMatch(/GRANT USAGE ON SCHEMA public TO audittrail_tenant_lookup_owner;/i);
    expect(migrationSql).toMatch(
      /GRANT SELECT \(id, is_active, atlassian_installation_id, atlassian_cloud_id\)\s+ON public\.organizations TO audittrail_tenant_lookup_owner;/i
    );

    // Function definition, ownership transfer, and immediate temporary CREATE revocation
    expect(migrationSql).toMatch(/CREATE FUNCTION public\.fn_auth_lookup_organization_by_atlassian/i);
    expect(migrationSql).toMatch(/SECURITY DEFINER/i);
    expect(migrationSql).toMatch(/SET search_path = pg_catalog, pg_temp/i);
    expect(migrationSql).toMatch(/FROM public\.organizations o/i);
    expect(migrationSql).toMatch(/GRANT CREATE ON SCHEMA public TO audittrail_tenant_lookup_owner;/i);
    expect(migrationSql).toMatch(
      /ALTER FUNCTION public\.fn_auth_lookup_organization_by_atlassian\(TEXT, TEXT\)\s+OWNER TO audittrail_tenant_lookup_owner;/i
    );
    expect(migrationSql).toMatch(/REVOKE CREATE ON SCHEMA public FROM audittrail_tenant_lookup_owner;/i);

    const grantCreateIdx = migrationSql.indexOf('GRANT CREATE ON SCHEMA public TO audittrail_tenant_lookup_owner;');
    const alterOwnerIdx = migrationSql.indexOf('OWNER TO audittrail_tenant_lookup_owner;');
    const revokeCreateIdx = migrationSql.indexOf('REVOKE CREATE ON SCHEMA public FROM audittrail_tenant_lookup_owner;');
    expect(grantCreateIdx).toBeGreaterThan(-1);
    expect(alterOwnerIdx).toBeGreaterThan(grantCreateIdx);
    expect(revokeCreateIdx).toBeGreaterThan(alterOwnerIdx);

    // Function EXECUTE: revoke PUBLIC, grant ONLY audittrail_app
    expect(migrationSql).toMatch(/REVOKE ALL ON FUNCTION public\.fn_auth_lookup_organization_by_atlassian\(TEXT, TEXT\) FROM PUBLIC;/i);
    expect(migrationSql).toMatch(/GRANT EXECUTE ON FUNCTION public\.fn_auth_lookup_organization_by_atlassian\(TEXT, TEXT\) TO audittrail_app;/i);

    // No broad table grants, no unrelated table grants, and FORCE RLS preserved
    expect(migrationSql).toMatch(/audittrail_app must not hold SUPERUSER or BYPASSRLS/i);
    expect(migrationSql).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
    expect(migrationSql).not.toMatch(/GRANT SELECT ON (public\.)?organizations\b/i);
    expect(migrationSql).not.toMatch(/GRANT\s+\w+\s+ON\s+(public\.)?(users|roles|audit_events|user_password_credentials|email_outbox)\b/i);

    // Safe rollback: revoke EXECUTE, drop function, revoke owner grants, verify pg_shdepend/pg_auth_members before DROP ROLE
    expect(rollbackSql).toMatch(/REVOKE ALL ON FUNCTION public\.fn_auth_lookup_organization_by_atlassian\(TEXT, TEXT\) FROM PUBLIC;/i);
    expect(rollbackSql).toMatch(/REVOKE ALL ON FUNCTION public\.fn_auth_lookup_organization_by_atlassian\(TEXT, TEXT\) FROM audittrail_app;/i);
    expect(rollbackSql).toMatch(/DROP FUNCTION public\.fn_auth_lookup_organization_by_atlassian\(TEXT, TEXT\);/i);
    expect(rollbackSql).toMatch(/REVOKE ALL ON public\.organizations FROM audittrail_tenant_lookup_owner;/i);
    expect(rollbackSql).toMatch(/REVOKE CREATE, USAGE ON SCHEMA public FROM audittrail_tenant_lookup_owner;/i);
    expect(rollbackSql).toMatch(/pg_catalog\.pg_shdepend/i);
    expect(rollbackSql).toMatch(/pg_catalog\.pg_auth_members/i);
    expect(rollbackSql).toMatch(/ROLLBACK_BLOCKED/i);
    expect(rollbackSql).toMatch(/DROP ROLE audittrail_tenant_lookup_owner;/i);
    expect(rollbackSql).not.toMatch(/DROP TABLE/i);
    expect(rollbackSql).not.toMatch(/DISABLE ROW LEVEL SECURITY/i);
  });

  it('8. Existing FIT authentication rejects missing tokens / legacy headers and hides raw DB errors', async () => {
    // Missing Authorization + legacy X-Tenant-Id/X-User-Id -> 401 UNAUTHORIZED
    const unauthRes = await app.inject({
      method: 'GET',
      url: '/api/v1/organization',
      headers: {
        'x-tenant-id': orgAId,
        'x-user-id': 'spoofed-user',
      },
    });
    expect(unauthRes.statusCode).toBe(401);

    // Database query failure returns generic 503 without leaking SQL/connection details
    const failingClient = {
      query: jest.fn().mockRejectedValue(new Error('permission denied for table secret_internal_table')),
      release: jest.fn(),
    } as unknown as PoolClient;
    jest.spyOn(dbPool, 'connect').mockResolvedValue(failingClient as never);

    const headers = await fitAuth.authHeaders({
      installationId: 'inst-tenant-a',
      cloudId: 'cloud-tenant-a',
      accountId: 'acc-a',
    });
    const errRes = await app.inject({
      method: 'GET',
      url: '/api/v1/organization',
      headers,
    });
    expect(errRes.statusCode).toBe(503);
    const errBody = JSON.parse(errRes.body);
    expect(errBody.error).toBe('TENANT_RESOLUTION_UNAVAILABLE');
    expect(errRes.body).not.toContain('secret_internal_table');
  });
});

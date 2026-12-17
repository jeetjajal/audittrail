import crypto from 'crypto';
import { dbPool, withTenantTransaction } from '../src/middleware/tenant-context';
import { buildServer } from '../src/server';
import { createTestFitAuth, type TestFitAuthHarness } from './helpers/fit-test-auth';

const CORE_RLS_TABLES = [
  'organizations',
  'users',
  'roles',
  'role_permissions',
  'user_roles',
  'incidents',
  'capas',
  'electronic_signatures',
  'audit_events',
  'user_password_credentials',
  'refresh_sessions',
  'auth_action_tokens',
  'email_outbox',
];

describe('AuditTrail AI - Health Endpoints & Diagnostics', () => {
  let fitAuth: TestFitAuthHarness;
  let app: ReturnType<typeof buildServer>;
  const testOrgId = crypto.randomUUID();
  const testUserId = crypto.randomUUID();
  const testRoleId = crypto.randomUUID();
  const suffix = Date.now();
  const testCloudId = `health-cloud-${suffix}`;
  const testInstId = `health-inst-${suffix}`;
  const testAccId = `health-acc-${suffix}`;

  beforeAll(async () => {
    fitAuth = await createTestFitAuth();
    app = buildServer({ fitJwksOverride: fitAuth.fitJwksOverride });
    await app.ready();

    await withTenantTransaction(testOrgId, async (client) => {
      await client.query(
        `INSERT INTO organizations (id, name, slug, atlassian_cloud_id, atlassian_installation_id)
         VALUES ($1, 'Health Check Org', $2, $3, $4)
         ON CONFLICT (id) DO NOTHING;`,
        [testOrgId, `health-org-${suffix}`, testCloudId, testInstId]
      );
      await client.query(
        `INSERT INTO roles (id, organization_id, code, name, description)
         VALUES ($1, $2, 'HEALTH_ADMIN', 'Health Diagnostics Reader', 'Test Role')
         ON CONFLICT DO NOTHING;`,
        [testRoleId, testOrgId]
      );
      await client.query(
        `INSERT INTO users (id, organization_id, atlassian_account_id, email, full_name, job_title, is_active)
         VALUES ($1, $2, $3, 'health@test.internal', 'Health Admin', 'QA Director', TRUE)
         ON CONFLICT DO NOTHING;`,
        [testUserId, testOrgId, testAccId]
      );
      await client.query(
        `INSERT INTO user_roles (organization_id, user_id, role_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING;`,
        [testOrgId, testUserId, testRoleId]
      );
      await client.query(
        `INSERT INTO role_permissions (organization_id, role_id, permission_id)
         SELECT $1, $2, p.id FROM permissions p WHERE p.code = 'organization:read'
         ON CONFLICT DO NOTHING;`,
        [testOrgId, testRoleId]
      );
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health - should return UP with service metadata', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health',
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('UP');
    expect(body.service).toBe('audittrail-ai-remote-backend');
    expect(body.version).toBe('2.1.0');
    expect(typeof body.uptime).toBe('number');
  });

  it('GET /health/ready - should verify database connectivity and pool status', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/health/ready',
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('READY');
    expect(body.database).toBe('CONNECTED');
    expect(body.pool).toBeDefined();
    expect(typeof body.latencyMs).toBe('number');
  });

  it('GET /api/v1/health/database - should reject unauthenticated access and return diagnostics when authorized', async () => {
    const unauthRes = await app.inject({
      method: 'GET',
      url: '/api/v1/health/database',
    });
    expect(unauthRes.statusCode).toBe(401);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/health/database',
      headers: await fitAuth.authHeaders({
        installationId: testInstId,
        cloudId: testCloudId,
        accountId: testAccId,
      }),
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.status).toBe('UP');
    expect(body.database).toBe('CONNECTED');
    expect(body.applicationRole).toBe('audittrail_app');
    expect(body.password).toBeUndefined();
    expect(body.databaseUrl).toBeUndefined();

    // Dynamic catalog parity check using pg_catalog.pg_tables (consistent with /api/v1/health/database)
    const catalogRes = await dbPool.query<{
      total_tables: number;
      rls_tables: number;
      missing_rls: string[] | null;
      non_rls_tables: string[] | null;
    }>(
      `SELECT
         (SELECT count(*)::int FROM pg_catalog.pg_tables WHERE schemaname = 'public') AS total_tables,
         (SELECT count(*)::int FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND rowsecurity = true) AS rls_tables,
         (SELECT array_agg(t.tablename::text ORDER BY t.tablename)
          FROM pg_catalog.pg_tables t
          WHERE t.schemaname = 'public'
            AND t.tablename = ANY($1::text[])
            AND t.rowsecurity = false) AS missing_rls,
         (SELECT array_agg(t.tablename::text ORDER BY t.tablename)
          FROM pg_catalog.pg_tables t
          WHERE t.schemaname = 'public'
            AND t.rowsecurity = false) AS non_rls_tables;`,
      [CORE_RLS_TABLES]
    );

    const catalog = catalogRes.rows[0];
    expect(catalog.total_tables).toBeGreaterThanOrEqual(44);
    expect(catalog.rls_tables).toBeGreaterThanOrEqual(42);
    expect(body.totalTables).toBe(catalog.total_tables);
    expect(body.rlsEnforcedTables).toBe(catalog.rls_tables);
    // Only global tables (`oauth_transient_states`, `permissions`) sit outside tenant RLS
    expect(catalog.non_rls_tables).toEqual(['oauth_transient_states', 'permissions']);
    expect(body.rlsEnforcedTables).toBe(body.totalTables - (catalog.non_rls_tables?.length ?? 0));
    expect(catalog.missing_rls).toBeNull();
  });
});

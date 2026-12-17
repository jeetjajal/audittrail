import crypto from 'crypto';
import { Pool, PoolClient } from 'pg';
import { EmailOutboxRepository, OutboxCrypto } from '../src/auth';
import {
  assertDisposableTestDatabase,
  validateTestDatabaseUrl,
} from './helpers/test-db-guard';

const TEST_OUTBOX_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

/**
 * Live PostgreSQL 18.6 populated email_outbox cross-tenant RLS isolation suite.
 * Requires an approved disposable database via TEST_DATABASE_URL and refuses
 * to run against audittrail_dev or production targets.
 */
describe('Live PostgreSQL 18.6 Populated email_outbox Cross-Tenant Isolation', () => {
  const target = validateTestDatabaseUrl(process.env);
  const pool = new Pool({
    connectionString: target.connectionString,
    max: 4,
    connectionTimeoutMillis: 5000,
  });

  const tenantA = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const outboxAId = crypto.randomUUID();
  const outboxBId = crypto.randomUUID();

  const outboxCrypto = new OutboxCrypto({
    activeKeyId: 'test-disposable-v1',
    activeKey: TEST_OUTBOX_KEY,
  });

  const runInTx = async <T>(
    orgId: string | null,
    fn: (client: PoolClient) => Promise<T>
  ): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN;');
      if (orgId) {
        await client.query("SELECT pg_catalog.set_config('app.current_organization_id', $1, true);", [
          orgId,
        ]);
      }
      const out = await fn(client);
      await client.query('COMMIT;');
      return out;
    } catch (err) {
      await client.query('ROLLBACK;');
      throw err;
    } finally {
      client.release();
    }
  };

  const repo = new EmailOutboxRepository(pool, (orgId, cb) => runInTx(orgId, cb));

  beforeAll(async () => {
    await assertDisposableTestDatabase(pool, target.databaseName);

    const runSuffix = crypto.randomBytes(4).toString('hex');
    for (const [orgId, userId, label] of [
      [tenantA, userA, `outbox-iso-a-${runSuffix}`],
      [tenantB, userB, `outbox-iso-b-${runSuffix}`],
    ] as const) {
      await runInTx(orgId, async (client) => {
        await client.query(
          `INSERT INTO organizations (id, name, slug, is_active) VALUES ($1, $2, $3, TRUE);`,
          [orgId, `Disposable Outbox Org ${label}`, label]
        );
        await client.query(
          `INSERT INTO users (id, organization_id, email, full_name, auth_primary_method, is_active)
           VALUES ($1, $2, $3, $4, 'EMAIL_PASSWORD', TRUE);`,
          [userId, orgId, `${label}@disposable.test`, `User ${label}`]
        );
      });
    }
  });

  afterAll(async () => {
    // Scenario 6: Scoped cleanup of synthetic outbox rows & test fixtures only
    const cleanupTenant = async (orgId: string, userId: string, outboxId: string) => {
      await runInTx(orgId, async (client) => {
        await client.query(
          `UPDATE email_outbox SET status = 'FAILED', processing_started_at = NULL WHERE id = $1 AND status <> 'FAILED';`,
          [outboxId]
        );
        await client.query(`DELETE FROM email_outbox WHERE id = $1;`, [outboxId]);
      });
      try {
        await runInTx(orgId, async (client) => {
          await client.query(`DELETE FROM users WHERE id = $1;`, [userId]);
          await client.query(`DELETE FROM organizations WHERE id = $1;`, [orgId]);
        });
      } catch {
        // audit_sequence_counters RESTRICT FK may retain synthetic org shell until disposable DB drop
      }
    };

    try {
      await cleanupTenant(tenantA, userA, outboxAId);
      await cleanupTenant(tenantB, userB, outboxBId);
    } finally {
      await pool.end();
    }
  });

  it('Scenario 1 & 2: creates synthetic Tenant A & Tenant B outbox rows and enforces mutual read/claim isolation', async () => {
    const aadA = {
      organizationId: tenantA,
      userId: userA,
      templateType: 'EMAIL_VERIFY' as const,
      idempotencyKey: `iso-a-${outboxAId}`,
    };
    const aadB = {
      organizationId: tenantB,
      userId: userB,
      templateType: 'EMAIL_VERIFY' as const,
      idempotencyKey: `iso-b-${outboxBId}`,
    };

    await runInTx(tenantA, (client) =>
      repo.enqueueInTransaction(client, {
        id: outboxAId,
        ...aadA,
        recipientEmail: 'a@disposable.test',
        encryptedPayload: outboxCrypto.encrypt({ actionUrl: 'https://test/v?t=A' }, aadA),
        maxAttempts: 5,
      })
    );

    await runInTx(tenantB, (client) =>
      repo.enqueueInTransaction(client, {
        id: outboxBId,
        ...aadB,
        recipientEmail: 'b@disposable.test',
        encryptedPayload: outboxCrypto.encrypt({ actionUrl: 'https://test/v?t=B' }, aadB),
        maxAttempts: 5,
      })
    );

    const tenantASees = await runInTx(tenantA, (client) =>
      client.query<{ id: string; organization_id: string }>(
        'SELECT id, organization_id FROM email_outbox;'
      )
    );
    expect(tenantASees.rows.some((r) => r.id === outboxAId)).toBe(true);
    expect(tenantASees.rows.some((r) => r.id === outboxBId)).toBe(false);
    expect(tenantASees.rows.every((r) => r.organization_id === tenantA)).toBe(true);

    const tenantBSees = await runInTx(tenantB, (client) =>
      client.query<{ id: string; organization_id: string }>(
        'SELECT id, organization_id FROM email_outbox;'
      )
    );
    expect(tenantBSees.rows.some((r) => r.id === outboxBId)).toBe(true);
    expect(tenantBSees.rows.some((r) => r.id === outboxAId)).toBe(false);
    expect(tenantBSees.rows.every((r) => r.organization_id === tenantB)).toBe(true);

    const claimedA = await repo.claimTenantDueJobs(tenantA, 10, 120);
    expect(claimedA.every((r) => r.organizationId === tenantA)).toBe(true);
    expect(claimedA.some((r) => r.id === outboxBId)).toBe(false);
  });

  it('Scenario 3: hides all email_outbox rows when tenant context is unset', async () => {
    const res = await runInTx(null, (client) =>
      client.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM email_outbox;')
    );
    expect(res.rows[0].cnt).toBe(0);
  });

  it('Scenario 4: prevents Tenant A from updating Tenant B synthetic outbox row', async () => {
    const updateRes = await runInTx(tenantA, (client) =>
      client.query(
        `UPDATE email_outbox SET status = 'FAILED', processing_started_at = NULL WHERE id = $1 RETURNING id;`,
        [outboxBId]
      )
    );
    expect(updateRes.rowCount).toBe(0);

    const checkB = await runInTx(tenantB, (client) =>
      client.query<{ status: string }>('SELECT status FROM email_outbox WHERE id = $1;', [outboxBId])
    );
    expect(checkB.rows[0].status).toBe('PENDING');
  });

  it('Scenario 5: blocks cross-tenant DELETE and enforces terminal-only DELETE in owning tenant', async () => {
    const crossDelete = await runInTx(tenantA, (client) =>
      client.query('DELETE FROM email_outbox WHERE id = $1 RETURNING id;', [outboxBId])
    );
    expect(crossDelete.rowCount).toBe(0);

    // Non-terminal PENDING row in Tenant B cannot be deleted under RESTRICTIVE policy
    const nonTerminalDel = await runInTx(tenantB, (client) =>
      client.query('DELETE FROM email_outbox WHERE id = $1 RETURNING id;', [outboxBId])
    );
    expect(nonTerminalDel.rowCount).toBe(0);

    // Transitioning Tenant B synthetic row to terminal SENT allows scoped delete
    await repo.markSent(tenantB, outboxBId, 'disp-msg-b');
    const terminalDel = await runInTx(tenantB, (client) =>
      client.query('DELETE FROM email_outbox WHERE id = $1 RETURNING id;', [outboxBId])
    );
    expect(terminalDel.rowCount).toBe(1);
  });
});

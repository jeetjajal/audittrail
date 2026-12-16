import { AuditService } from '../services/audit-service';
import { TenantTransactionRunner } from './auth-context-service';
import { EmailOutboxRepository } from './email-outbox-repository';

export interface AuthCleanupSummary {
  organizationId: string;
  refreshSessionsDeleted: number;
  actionTokensDeleted: number;
  outboxRowsDeleted: number;
}

export interface AuthCleanupOptions {
  retentionDays?: number;
  batchLimit?: number;
}

/**
 * Idempotent tenant-scoped cleanup helper for expired authentication artifacts
 * (refresh_sessions, auth_action_tokens, and terminal email_outbox rows).
 * Designed for controlled scheduled jobs — never executes automatically at import.
 */
export class AuthCleanupService {
  private readonly runInTenantTx: TenantTransactionRunner;

  constructor(runInTenantTx: TenantTransactionRunner) {
    this.runInTenantTx = runInTenantTx;
  }

  public async purgeExpiredInTenant(
    organizationId: string,
    options: AuthCleanupOptions = {}
  ): Promise<AuthCleanupSummary> {
    const retentionDays = Math.max(1, Math.min(3650, Math.trunc(options.retentionDays ?? 30)));
    const batchLimit = Math.max(1, Math.min(5000, Math.trunc(options.batchLimit ?? 500)));

    const { refreshSessionsDeleted, actionTokensDeleted } = await this.runInTenantTx(
      organizationId,
      async (client) => {
        const refreshRes = await client.query(
          `WITH doomed AS (
             SELECT id
             FROM refresh_sessions
             WHERE organization_id = $1
               AND (
                 expires_at < CURRENT_TIMESTAMP - ($2::int * INTERVAL '1 day')
                 OR (revoked_at IS NOT NULL AND revoked_at < CURRENT_TIMESTAMP - ($2::int * INTERVAL '1 day'))
               )
             LIMIT $3
           )
           DELETE FROM refresh_sessions rs
           USING doomed d
           WHERE rs.organization_id = $1 AND rs.id = d.id;`,
          [organizationId, retentionDays, batchLimit]
        );

        const tokenRes = await client.query(
          `WITH doomed AS (
             SELECT id
             FROM auth_action_tokens
             WHERE organization_id = $1
               AND (
                 expires_at < CURRENT_TIMESTAMP - ($2::int * INTERVAL '1 day')
                 OR (consumed_at IS NOT NULL AND consumed_at < CURRENT_TIMESTAMP - ($2::int * INTERVAL '1 day'))
               )
             LIMIT $3
           )
           DELETE FROM auth_action_tokens t
           USING doomed d
           WHERE t.organization_id = $1 AND t.id = d.id;`,
          [organizationId, retentionDays, batchLimit]
        );

        return {
          refreshSessionsDeleted: refreshRes.rowCount || 0,
          actionTokensDeleted: tokenRes.rowCount || 0,
        };
      }
    );

    const outboxRepo = new EmailOutboxRepository(undefined, this.runInTenantTx);
    const outboxRowsDeleted = await outboxRepo.purgeExpiredInTenant(
      organizationId,
      retentionDays,
      retentionDays * 3
    );

    const totalDeleted = refreshSessionsDeleted + actionTokensDeleted + outboxRowsDeleted;
    if (totalDeleted > 0) {
      await this.runInTenantTx(organizationId, async (client) => {
        await AuditService.recordAuditEvent(client, {
          organizationId,
          entityName: 'auth_cleanup',
          entityId: organizationId,
          action: 'DELETE',
          reasonForChange: 'Idempotent purge of expired authentication artifacts',
          afterState: {
            retentionDays,
            refreshSessionsDeleted,
            actionTokensDeleted,
            outboxRowsDeleted,
          },
        });
      });
    }

    return {
      organizationId,
      refreshSessionsDeleted,
      actionTokensDeleted,
      outboxRowsDeleted,
    };
  }
}

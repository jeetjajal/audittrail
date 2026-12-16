import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { redactSensitiveData } from '../auth';
import { config } from '../config';
import { requireAnyPermission } from '../middleware/auth-rbac';
import { dbPool } from '../middleware/tenant-context';
import { S3Service } from '../services/s3-service';

export async function healthRoutes(fastify: FastifyInstance): Promise<void> {
  // GET /health and /api/v1/health - Basic liveness probe
  const healthHandler = async (_req: FastifyRequest, reply: FastifyReply) => {
    return reply.status(200).send({
      status: 'UP',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      service: 'audittrail-ai-remote-backend',
      version: '2.1.0',
    });
  };
  fastify.get('/health', healthHandler);
  fastify.get('/api/v1/health', healthHandler);

  // GET /health/ready - Readiness probe (checks pool responsiveness without exposing internal DB errors)
  fastify.get('/health/ready', async (req: FastifyRequest, reply: FastifyReply) => {
    const startTime = Date.now();
    const pool = req.server.pgPool ?? dbPool;
    try {
      const client = await pool.connect();
      try {
        const res = await client.query('SELECT 1 as alive;');
        const latencyMs = Date.now() - startTime;
        if (res.rows[0]?.alive === 1) {
          return reply.status(200).send({
            status: 'READY',
            database: 'CONNECTED',
            dependencies: {
              database: 'CONNECTED',
              redisConfigured: Boolean(config.rateLimitRedisUrl && config.rateLimitRedisUrl.trim().length > 0),
              storageConfigured: S3Service.isConfigured(),
            },
            pool: {
              total: pool.totalCount,
              idle: pool.idleCount,
              waiting: pool.waitingCount,
            },
            latencyMs,
            timestamp: new Date().toISOString(),
          });
        }
        return reply.status(503).send({
          status: 'UNREADY',
          database: 'UNEXPECTED_RESPONSE',
          latencyMs,
        });
      } finally {
        client.release();
      }
    } catch (err) {
      req.log.warn(
        {
          event: 'HEALTH_READY_DB_ERROR',
          errName: (err as Error)?.name || 'Error',
          errMessage: redactSensitiveData((err as Error)?.message || 'Readiness check failed'),
          correlationId: req.correlationId,
        },
        'Database readiness check failed'
      );
      return reply.status(503).send({
        status: 'UNREADY',
        database: 'DISCONNECTED',
        error: 'DATABASE_UNAVAILABLE',
        message: 'Database connectivity check failed',
        timestamp: new Date().toISOString(),
      });
    }
  });
}

export async function databaseHealthRoutes(fastify: FastifyInstance): Promise<void> {
  // GET /api/v1/health/database - Protected database diagnostic endpoint
  fastify.get(
    '/database',
    { preHandler: requireAnyPermission('organization:read', 'PLATFORM_SYSTEM_AUDIT') },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const startTime = Date.now();
      const pool = req.server.pgPool ?? dbPool;
      try {
        const client = await pool.connect();
        try {
          const roleRes = await client.query('SELECT current_user, current_database(), version();');
          const countRes = await client.query(
            "SELECT count(*) as total_tables FROM pg_catalog.pg_tables WHERE schemaname = 'public';"
          );
          const rlsRes = await client.query(
            "SELECT count(*) as rls_tables FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND rowsecurity = true;"
          );
          const latencyMs = Date.now() - startTime;

          return reply.status(200).send({
            status: 'UP',
            database: 'CONNECTED',
            databaseName: roleRes.rows[0]?.current_database,
            applicationRole: roleRes.rows[0]?.current_user,
            postgresVersion: roleRes.rows[0]?.version?.split(' on ')[0],
            totalTables: parseInt(countRes.rows[0]?.total_tables || '0', 10),
            rlsEnforcedTables: parseInt(rlsRes.rows[0]?.rls_tables || '0', 10),
            poolStats: {
              total: pool.totalCount,
              idle: pool.idleCount,
              waiting: pool.waitingCount,
            },
            latencyMs,
            timestamp: new Date().toISOString(),
          });
        } finally {
          client.release();
        }
      } catch (err) {
        req.log.error(
          {
            event: 'HEALTH_DATABASE_DIAGNOSTICS_ERROR',
            errName: (err as Error)?.name || 'Error',
            errMessage: redactSensitiveData((err as Error)?.message || 'Diagnostics query failed'),
            correlationId: req.correlationId,
          },
          'Database diagnostics query failed'
        );
        return reply.status(500).send({
          status: 'DOWN',
          database: 'ERROR',
          error: 'DATABASE_DIAGNOSTICS_UNAVAILABLE',
          message: 'Database diagnostics unavailable',
          timestamp: new Date().toISOString(),
        });
      }
    }
  );
}

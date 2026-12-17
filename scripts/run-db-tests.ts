import 'dotenv/config';
import { spawnSync } from 'child_process';
import { Pool } from 'pg';
import { validateTestDatabaseUrl, type ValidatedTestDbTarget } from '../tests/helpers/test-db-guard';

const DB_TEST_FILES = [
  'tests/health-routes.test.ts',
  'tests/auth-foundation.test.ts',
  'tests/auth-b2-routes.test.ts',
  'tests/outbox-db-isolation.test.ts',
  'tests/audit-verification.test.ts',
  'tests/b2-evidence-storage.test.ts',
  'tests/business-workflow-e2e.test.ts',
  'tests/end-to-end-workflow.test.ts',
  'tests/phase-3-routes.test.ts',
];

const EXPECTED_DISPOSABLE_DB = 'audittrail_test_disposable';
const EXPECTED_RUNTIME_ROLE = 'audittrail_app';

export interface PreflightPoolLike {
  query: (sql: string) => Promise<{ rows: Array<{ db?: unknown; usr?: unknown }> }>;
  end: () => Promise<void>;
}

export interface DbTestRunnerDeps {
  env?: NodeJS.ProcessEnv;
  extraArgs?: string[];
  createPool?: (connectionString: string) => PreflightPoolLike;
  spawnJest?: typeof spawnSync;
  logger?: Pick<Console, 'log' | 'error'>;
}

function defaultCreatePool(connectionString: string): PreflightPoolLike {
  return new Pool({
    connectionString,
    max: 1,
    connectionTimeoutMillis: 5000,
  });
}

function isAuthFailure(err: unknown): boolean {
  const pgErr = err as { code?: unknown; message?: unknown } | undefined;
  const code = typeof pgErr?.code === 'string' ? pgErr.code : '';
  const msg = typeof pgErr?.message === 'string' ? pgErr.message : '';
  return code === '28P01' || code === '28000' || /password authentication failed/i.test(msg);
}

export async function verifyDisposableDbPreflight(
  target: ValidatedTestDbTarget,
  createPool: (connectionString: string) => PreflightPoolLike = defaultCreatePool
): Promise<{ db: string; usr: string }> {
  if (target.databaseName !== EXPECTED_DISPOSABLE_DB) {
    throw new Error(
      `DB_TEST_BLOCKED: Expected disposable database '${EXPECTED_DISPOSABLE_DB}', got '${target.databaseName}'.`
    );
  }
  if (target.username !== EXPECTED_RUNTIME_ROLE) {
    throw new Error(
      `DB_TEST_BLOCKED: Expected test runtime role '${EXPECTED_RUNTIME_ROLE}', got '${target.username}'.`
    );
  }

  const pool = createPool(target.connectionString);
  try {
    let result: { rows: Array<{ db?: unknown; usr?: unknown }> };
    try {
      result = await pool.query('SELECT current_database() AS db, current_user AS usr;');
    } catch (err) {
      if (isAuthFailure(err)) {
        throw new Error(
          'Disposable database preflight failed: PostgreSQL rejected authentication for the configured test role. Verify the process-scoped TEST_DATABASE_URL credential locally.'
        );
      }
      const code = typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : 'CONNECTION_ERROR';
      throw new Error(
        `Disposable database preflight failed: Unable to connect to '${target.databaseName}' on ${target.hostname}:${target.port} (${code}).`
      );
    }

    const row = result.rows[0];
    const actualDb = typeof row?.db === 'string' ? row.db : '';
    const actualUser = typeof row?.usr === 'string' ? row.usr : '';

    if (actualDb !== EXPECTED_DISPOSABLE_DB || actualDb !== target.databaseName) {
      throw new Error(
        `DB_TEST_BLOCKED: Live database mismatch (expected '${EXPECTED_DISPOSABLE_DB}', got '${actualDb || 'unknown'}').`
      );
    }
    if (actualUser !== EXPECTED_RUNTIME_ROLE || actualUser !== target.username) {
      throw new Error(
        `DB_TEST_BLOCKED: Live database user mismatch (expected '${EXPECTED_RUNTIME_ROLE}', got '${actualUser || 'unknown'}').`
      );
    }

    return { db: actualDb, usr: actualUser };
  } finally {
    await pool.end().catch(() => undefined);
  }
}

export async function runDbTests(deps: DbTestRunnerDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const logger = deps.logger ?? console;
  const target = validateTestDatabaseUrl(env);

  const originalDatabaseUrl = env.DATABASE_URL?.trim();
  if (!originalDatabaseUrl) {
    throw new Error('DB_TEST_BLOCKED: DATABASE_URL must be set before launching the DB test runner.');
  }

  await verifyDisposableDbPreflight(target, deps.createPool);
  logger.log(
    `[test:db] Verified live disposable DB connection to '${target.databaseName}' on ${target.hostname}:${target.port} as '${target.username}'.`
  );

  const extraArgs = deps.extraArgs ?? process.argv.slice(2);
  const jestBin = require.resolve('jest/bin/jest');
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    // Preserve original DATABASE_URL for guard comparison while routing app config/dbPool to TEST_DATABASE_URL
    TEST_DB_RUNNER_ACTIVE: '1',
    ORIGINAL_DATABASE_URL: originalDatabaseUrl,
    DATABASE_URL: target.connectionString,
    NODE_ENV: 'test',
  };

  const spawnJest = deps.spawnJest ?? spawnSync;
  const result = spawnJest(
    process.execPath,
    [jestBin, '--runInBand', '--detectOpenHandles', ...DB_TEST_FILES, ...extraArgs],
    {
      stdio: 'inherit',
      env: childEnv,
    }
  );

  if (result.error) {
    throw new Error(`[test:db] Failed to launch Jest: ${result.error.message}`);
  }
  return result.status ?? 1;
}

if (require.main === module) {
  runDbTests()
    .then((exitCode) => {
      process.exit(exitCode);
    })
    .catch((err) => {
      console.error((err as Error).message);
      process.exit(1);
    });
}

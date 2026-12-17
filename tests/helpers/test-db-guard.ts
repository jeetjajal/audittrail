import { Pool } from 'pg';

const PROTECTED_DB_NAMES = new Set([
  'audittrail_dev',
  'audittrail_prod',
  'audittrail',
  'postgres',
  'template0',
  'template1',
  'jeet_database',
  'resolvepay',
]);

const PROTECTED_HOST_PATTERNS = [/onrender\.com$/i, /amazonaws\.com$/i, /neon\.tech$/i, /supabase\.co$/i];

export interface ValidatedTestDbTarget {
  connectionString: string;
  hostname: string;
  port: number;
  databaseName: string;
  username: string;
}

/**
 * Validates TEST_DATABASE_URL fail-closed before any database test executes.
 * Never falls back to DATABASE_URL and explicitly rejects dev/prod targets.
 */
export function validateTestDatabaseUrl(env: NodeJS.ProcessEnv = process.env): ValidatedTestDbTarget {
  const testUrl = env.TEST_DATABASE_URL?.trim();
  if (!testUrl) {
    throw new Error(
      'DB_TEST_BLOCKED: TEST_DATABASE_URL is not set. Database tests never fall back to DATABASE_URL or run against audittrail_dev.'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(testUrl);
  } catch {
    throw new Error('DB_TEST_BLOCKED: TEST_DATABASE_URL is not a valid PostgreSQL connection URI.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('DB_TEST_BLOCKED: TEST_DATABASE_URL must use postgres:// or postgresql:// protocol.');
  }

  const databaseName = parsed.pathname.replace(/^\/+/, '');
  const normalizedDb = databaseName.toLowerCase();
  const hostname = parsed.hostname.toLowerCase();
  const username = decodeURIComponent(parsed.username || '');

  if (!databaseName) {
    throw new Error('DB_TEST_BLOCKED: TEST_DATABASE_URL must include a target database name.');
  }

  if (
    PROTECTED_DB_NAMES.has(normalizedDb) ||
    normalizedDb.includes('prod') ||
    normalizedDb.endsWith('_dev')
  ) {
    throw new Error(
      `DB_TEST_BLOCKED: Refusing protected or non-disposable database '${databaseName}'. Point TEST_DATABASE_URL to an approved disposable test database.`
    );
  }

  if (PROTECTED_HOST_PATTERNS.some((pat) => pat.test(hostname))) {
    throw new Error(
      `DB_TEST_BLOCKED: Refusing remote cloud host '${hostname}' for automated DB integration tests.`
    );
  }

  // Guard against comparing TEST_DATABASE_URL against itself when run-db-tests.ts overrides child DATABASE_URL.
  // When runner metadata is present, validate it fail-closed and compare against ORIGINAL_DATABASE_URL.
  const runnerActive = env.TEST_DB_RUNNER_ACTIVE;
  if (runnerActive !== undefined) {
    if (runnerActive !== '1') {
      throw new Error(
        `DB_TEST_BLOCKED: Invalid TEST_DB_RUNNER_ACTIVE value ('${runnerActive}'). Expected '1' or unset.`
      );
    }

    const originalDatabaseUrl = env.ORIGINAL_DATABASE_URL?.trim();
    if (!originalDatabaseUrl) {
      throw new Error(
        'DB_TEST_BLOCKED: TEST_DB_RUNNER_ACTIVE=1 requires a valid ORIGINAL_DATABASE_URL.'
      );
    }

    let origParsed: URL;
    try {
      origParsed = new URL(originalDatabaseUrl);
    } catch {
      throw new Error('DB_TEST_BLOCKED: ORIGINAL_DATABASE_URL is not a valid URL.');
    }

    if (origParsed.protocol !== 'postgres:' && origParsed.protocol !== 'postgresql:') {
      throw new Error(
        `DB_TEST_BLOCKED: ORIGINAL_DATABASE_URL must use postgres:// or postgresql:// (got '${origParsed.protocol}').`
      );
    }

    const origDb = origParsed.pathname.replace(/^\/+/, '').toLowerCase();
    if (!origDb) {
      throw new Error('DB_TEST_BLOCKED: ORIGINAL_DATABASE_URL must specify a database name.');
    }

    if (origParsed.hostname.toLowerCase() === hostname && origDb === normalizedDb) {
      throw new Error(
        `DB_TEST_BLOCKED: TEST_DATABASE_URL resolves to the same database ('${databaseName}') as ORIGINAL_DATABASE_URL.`
      );
    }
  } else {
    const envDatabaseUrl = env.DATABASE_URL?.trim();
    if (envDatabaseUrl) {
      try {
        const devParsed = new URL(envDatabaseUrl);
        const devDb = devParsed.pathname.replace(/^\/+/, '').toLowerCase();
        if (devParsed.hostname.toLowerCase() === hostname && devDb === normalizedDb) {
          throw new Error(
            `DB_TEST_BLOCKED: TEST_DATABASE_URL resolves to the same database ('${databaseName}') as DATABASE_URL.`
          );
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('DB_TEST_BLOCKED:')) {
          throw err;
        }
      }
    }
  }

  return {
    connectionString: testUrl,
    hostname,
    port: Number(parsed.port || 5432),
    databaseName,
    username,
  };
}

/**
 * Verifies live database identity and least-privilege runtime role before executing mutations.
 */
export async function assertDisposableTestDatabase(pool: Pool, expectedDbName: string): Promise<void> {
  const res = await pool.query<{
    current_database: string;
    current_user: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(`
    SELECT
      pg_catalog.current_database() AS current_database,
      CURRENT_USER AS current_user,
      r.rolsuper,
      r.rolbypassrls
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = CURRENT_USER;
  `);

  const row = res.rows[0];
  if (!row) {
    throw new Error('DB_TEST_BLOCKED: Unable to verify runtime role identity.');
  }
  if (
    row.current_database.toLowerCase() !== expectedDbName.toLowerCase() ||
    PROTECTED_DB_NAMES.has(row.current_database.toLowerCase())
  ) {
    throw new Error(
      `DB_TEST_BLOCKED: Connected database '${row.current_database}' does not match disposable target '${expectedDbName}'.`
    );
  }
  if (row.rolsuper || row.rolbypassrls) {
    throw new Error(
      `DB_TEST_BLOCKED: Runtime test connection '${row.current_user}' must not hold SUPERUSER or BYPASSRLS (RLS tests require unprivileged role).`
    );
  }
}

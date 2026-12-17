import { validateTestDatabaseUrl } from './helpers/test-db-guard';
import { runDbTests, type PreflightPoolLike } from '../scripts/run-db-tests';

describe('Disposable Test Database Safety Guard', () => {
  it('blocks execution when TEST_DATABASE_URL is unset (no fallback to DATABASE_URL)', () => {
    expect(() =>
      validateTestDatabaseUrl({
        DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_dev',
      } as NodeJS.ProcessEnv)
    ).toThrow(/TEST_DATABASE_URL is not set/);
  });

  it('refuses audittrail_dev, protected cluster DBs, _dev/_prod names, and cloud hosts', () => {
    for (const dbName of ['audittrail_dev', 'audittrail_prod', 'audittrail', 'postgres', 'jeet_database', 'resolvepay', 'custom_dev', 'staging_prod']) {
      expect(() =>
        validateTestDatabaseUrl({
          TEST_DATABASE_URL: `postgres://audittrail_app:pw@localhost:5432/${dbName}`,
        } as NodeJS.ProcessEnv)
      ).toThrow(/DB_TEST_BLOCKED/);
    }

    expect(() =>
      validateTestDatabaseUrl({
        TEST_DATABASE_URL: 'postgres://audittrail_app:pw@db.onrender.com:5432/isolated_test',
      } as NodeJS.ProcessEnv)
    ).toThrow(/DB_TEST_BLOCKED/);
  });

  it('refuses TEST_DATABASE_URL pointing to the same database as DATABASE_URL on direct invocation', () => {
    expect(() =>
      validateTestDatabaseUrl({
        DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/shared_custom',
        TEST_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/shared_custom',
      } as NodeJS.ProcessEnv)
    ).toThrow(/same database/);
  });

  it('accepts an explicit local disposable test database URI on direct invocation', () => {
    const target = validateTestDatabaseUrl({
      DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_dev',
      TEST_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
    } as NodeJS.ProcessEnv);

    expect(target.databaseName).toBe('audittrail_test_disposable');
    expect(target.hostname).toBe('localhost');
    expect(target.port).toBe(5432);
    expect(target.username).toBe('audittrail_app');
  });

  it('accepts overridden child DATABASE_URL when runner metadata points ORIGINAL_DATABASE_URL to audittrail_dev', () => {
    const target = validateTestDatabaseUrl({
      TEST_DB_RUNNER_ACTIVE: '1',
      ORIGINAL_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_dev',
      DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
      TEST_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
    } as NodeJS.ProcessEnv);

    expect(target.databaseName).toBe('audittrail_test_disposable');
    expect(target.hostname).toBe('localhost');
  });

  it('refuses runner metadata when ORIGINAL_DATABASE_URL resolves to the same database as TEST_DATABASE_URL', () => {
    expect(() =>
      validateTestDatabaseUrl({
        TEST_DB_RUNNER_ACTIVE: '1',
        ORIGINAL_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
        DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
        TEST_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
      } as NodeJS.ProcessEnv)
    ).toThrow(/ORIGINAL_DATABASE_URL/);
  });

  it('fails closed on invalid or malformed runner metadata', () => {
    expect(() =>
      validateTestDatabaseUrl({
        TEST_DB_RUNNER_ACTIVE: '0',
        ORIGINAL_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_dev',
        TEST_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
      } as NodeJS.ProcessEnv)
    ).toThrow(/Invalid TEST_DB_RUNNER_ACTIVE/);

    expect(() =>
      validateTestDatabaseUrl({
        TEST_DB_RUNNER_ACTIVE: '1',
        TEST_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
      } as NodeJS.ProcessEnv)
    ).toThrow(/ORIGINAL_DATABASE_URL/);

    expect(() =>
      validateTestDatabaseUrl({
        TEST_DB_RUNNER_ACTIVE: '1',
        ORIGINAL_DATABASE_URL: 'not-a-valid-url',
        TEST_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
      } as NodeJS.ProcessEnv)
    ).toThrow(/ORIGINAL_DATABASE_URL/);

    expect(() =>
      validateTestDatabaseUrl({
        TEST_DB_RUNNER_ACTIVE: '1',
        ORIGINAL_DATABASE_URL: 'http://localhost:5432/audittrail_dev',
        TEST_DATABASE_URL: 'postgres://audittrail_app:pw@localhost:5432/audittrail_test_disposable',
      } as NodeJS.ProcessEnv)
    ).toThrow(/ORIGINAL_DATABASE_URL/);
  });
});

describe('DB Test Runner Live Preflight Safeguards', () => {
  const secretPw = 's3cr3t_test_pw_never_log';
  const validEnv = {
    DATABASE_URL: 'postgres://audittrail_app:dev_pw@127.0.0.1:5432/audittrail_dev',
    TEST_DATABASE_URL: `postgresql://audittrail_app:${secretPw}@127.0.0.1:5432/audittrail_test_disposable`,
  } as NodeJS.ProcessEnv;

  it('1 & 5. succeeds when live DB and user match and closes temporary pool', async () => {
    const query = jest.fn(async () => ({
      rows: [{ db: 'audittrail_test_disposable', usr: 'audittrail_app' }],
    }));
    const end = jest.fn(async () => undefined);
    const createPool = jest.fn((): PreflightPoolLike => ({ query, end }));
    const spawnJest = jest.fn(() => ({ status: 0 } as never));
    const logs: string[] = [];

    const exitCode = await runDbTests({
      env: validEnv,
      extraArgs: [],
      createPool,
      spawnJest,
      logger: { log: (msg: string) => logs.push(msg), error: jest.fn() },
    });

    expect(exitCode).toBe(0);
    expect(createPool).toHaveBeenCalledWith(validEnv.TEST_DATABASE_URL);
    expect(query).toHaveBeenCalledWith('SELECT current_database() AS db, current_user AS usr;');
    expect(end).toHaveBeenCalledTimes(1);
    expect(spawnJest).toHaveBeenCalledTimes(1);

    const spawnEnv = (spawnJest.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv }])[2].env;
    expect(spawnEnv.DATABASE_URL).toBe(validEnv.TEST_DATABASE_URL);
    expect(spawnEnv.TEST_DB_RUNNER_ACTIVE).toBe('1');
    expect(spawnEnv.ORIGINAL_DATABASE_URL).toBe(validEnv.DATABASE_URL);
    expect(logs.join('\n')).not.toContain(secretPw);
  });

  it('2, 5 & 6. stops Jest on authentication failure, closes pool, and never leaks credentials', async () => {
    const authErr = Object.assign(
      new Error(`password authentication failed for user "audittrail_app" using ${secretPw}`),
      { code: '28P01' }
    );
    const query = jest.fn(async () => {
      throw authErr;
    });
    const end = jest.fn(async () => undefined);
    const createPool = jest.fn((): PreflightPoolLike => ({ query, end }));
    const spawnJest = jest.fn();

    let caughtMessage = '';
    try {
      await runDbTests({
        env: validEnv,
        extraArgs: [],
        createPool,
        spawnJest,
        logger: { log: jest.fn(), error: jest.fn() },
      });
    } catch (err) {
      caughtMessage = (err as Error).message;
    }

    expect(caughtMessage).toBe(
      'Disposable database preflight failed: PostgreSQL rejected authentication for the configured test role. Verify the process-scoped TEST_DATABASE_URL credential locally.'
    );
    expect(caughtMessage).not.toContain(secretPw);
    expect(end).toHaveBeenCalledTimes(1);
    expect(spawnJest).not.toHaveBeenCalled();
  });

  it('3. stops Jest when live current_database() mismatches audittrail_test_disposable', async () => {
    const query = jest.fn(async () => ({
      rows: [{ db: 'audittrail_dev', usr: 'audittrail_app' }],
    }));
    const end = jest.fn(async () => undefined);
    const spawnJest = jest.fn();

    await expect(
      runDbTests({
        env: validEnv,
        extraArgs: [],
        createPool: () => ({ query, end }),
        spawnJest,
        logger: { log: jest.fn(), error: jest.fn() },
      })
    ).rejects.toThrow(/Live database mismatch/);

    expect(end).toHaveBeenCalledTimes(1);
    expect(spawnJest).not.toHaveBeenCalled();
  });

  it('4. stops Jest when live current_user mismatches audittrail_app', async () => {
    const query = jest.fn(async () => ({
      rows: [{ db: 'audittrail_test_disposable', usr: 'postgres' }],
    }));
    const end = jest.fn(async () => undefined);
    const spawnJest = jest.fn();

    await expect(
      runDbTests({
        env: validEnv,
        extraArgs: [],
        createPool: () => ({ query, end }),
        spawnJest,
        logger: { log: jest.fn(), error: jest.fn() },
      })
    ).rejects.toThrow(/Live database user mismatch/);

    expect(end).toHaveBeenCalledTimes(1);
    expect(spawnJest).not.toHaveBeenCalled();
  });

  it('7 & 8. never falls back to DATABASE_URL and preserves protected-database safeguards', async () => {
    const createPool = jest.fn();
    const spawnJest = jest.fn();

    await expect(
      runDbTests({
        env: { DATABASE_URL: validEnv.DATABASE_URL } as NodeJS.ProcessEnv,
        extraArgs: [],
        createPool,
        spawnJest,
        logger: { log: jest.fn(), error: jest.fn() },
      })
    ).rejects.toThrow(/TEST_DATABASE_URL is not set/);

    await expect(
      runDbTests({
        env: {
          DATABASE_URL: validEnv.DATABASE_URL,
          TEST_DATABASE_URL: 'postgresql://audittrail_app:pw@127.0.0.1:5432/audittrail_dev',
        } as NodeJS.ProcessEnv,
        extraArgs: [],
        createPool,
        spawnJest,
        logger: { log: jest.fn(), error: jest.fn() },
      })
    ).rejects.toThrow(/DB_TEST_BLOCKED/);

    expect(createPool).not.toHaveBeenCalled();
    expect(spawnJest).not.toHaveBeenCalled();
  });

  it('ensures tests/auth-b2-routes.test.ts uses validateTestDatabaseUrl instead of unguarded config.databaseUrl', () => {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const src = fs.readFileSync(path.resolve(__dirname, 'auth-b2-routes.test.ts'), 'utf8');
    expect(src).toContain('validateTestDatabaseUrl(process.env)');
    expect(src).not.toMatch(/connectionString:\s*config\.databaseUrl/);
  });
});

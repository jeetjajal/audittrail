import { FastifyReply, FastifyRequest } from 'fastify';
import net from 'net';
import tls from 'tls';
import { AppEnvironment } from '../config';

export interface RedisRateLimitClient {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<[number, number]>;
  ping?(): Promise<void>;
}

export interface ManagedRedisRateLimitClient extends RedisRateLimitClient {
  close(): Promise<void>;
}

export interface RateLimitStoreResult {
  current: number;
  ttl: number;
}

export interface FastifyRateLimitStore {
  incr(key: string, cb: (err: Error | null, result?: RateLimitStoreResult) => void): void;
  child(routeOptions: { timeWindow?: number; [key: string]: unknown }): FastifyRateLimitStore;
}

const ATOMIC_INCR_PEXPIRE_LUA = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`.trim();

export class RateLimitStoreUnavailableError extends Error {
  public readonly statusCode = 503;
  public readonly code = 'RATE_LIMIT_STORE_UNAVAILABLE';

  constructor(message = 'Distributed rate-limit store is unavailable') {
    super(message);
    this.name = 'RateLimitStoreUnavailableError';
  }
}

/**
 * Atomic Redis-backed rate-limit store compatible with @fastify/rate-limit.
 * Fails closed (503 RATE_LIMIT_STORE_UNAVAILABLE) on Redis errors in staging/production
 * so multi-instance deployments never silently degrade to unbounded traffic.
 */
export function createRedisRateLimitStore(
  client: RedisRateLimitClient,
  options: {
    timeWindowMs?: number;
    keyPrefix?: string;
    environment?: AppEnvironment;
  } = {}
): FastifyRateLimitStore {
  const timeWindowMs = Math.max(1000, options.timeWindowMs ?? 60_000);
  const keyPrefix = options.keyPrefix ?? 'audittrail:rl:';

  return {
    incr(key: string, cb: (err: Error | null, result?: RateLimitStoreResult) => void): void {
      const namespacedKey = `${keyPrefix}${key}`;
      client
        .eval(ATOMIC_INCR_PEXPIRE_LUA, 1, namespacedKey, timeWindowMs)
        .then(([current, ttl]) => {
          cb(null, {
            current: Number(current),
            ttl: Math.max(1, Number(ttl)),
          });
        })
        .catch(() => {
          cb(new RateLimitStoreUnavailableError());
        });
    },
    child(routeOptions: { timeWindow?: number }): FastifyRateLimitStore {
      const childWindow =
        typeof routeOptions.timeWindow === 'number' && routeOptions.timeWindow > 0
          ? routeOptions.timeWindow
          : timeWindowMs;
      return createRedisRateLimitStore(client, {
        timeWindowMs: childWindow,
        keyPrefix,
        environment: options.environment,
      });
    },
  };
}

/**
 * Constructor wrapper compatible with @fastify/rate-limit's `new Store(globalParams)` contract.
 */
export function createRedisRateLimitStoreClass(
  client: RedisRateLimitClient,
  options: {
    timeWindowMs?: number;
    keyPrefix?: string;
    environment?: AppEnvironment;
  } = {}
): new (globalParams?: { timeWindow?: number }) => FastifyRateLimitStore {
  return class RedisRateLimitStore implements FastifyRateLimitStore {
    private readonly delegate: FastifyRateLimitStore;

    constructor(globalParams?: { timeWindow?: number }) {
      const tw =
        typeof globalParams?.timeWindow === 'number' && globalParams.timeWindow > 0
          ? globalParams.timeWindow
          : options.timeWindowMs;
      this.delegate = createRedisRateLimitStore(client, {
        ...options,
        timeWindowMs: tw,
      });
    }

    public incr(key: string, cb: (err: Error | null, result?: RateLimitStoreResult) => void): void {
      this.delegate.incr(key, cb);
    }

    public child(routeOptions: { timeWindow?: number; [key: string]: unknown }): FastifyRateLimitStore {
      return this.delegate.child(routeOptions);
    }
  };
}

export function validateDistributedRateLimitConfig(
  environment: AppEnvironment,
  redisUrl?: string,
  requireDistributed = false
): void {
  if (environment === 'production' || environment === 'staging') {
    if (!requireDistributed) {
      throw new Error(
        `REQUIRE_DISTRIBUTED_RATE_LIMIT=true is mandatory in '${environment}' environment`
      );
    }
    if (!redisUrl || !redisUrl.trim()) {
      throw new Error(
        `RATE_LIMIT_REDIS_URL is required in '${environment}' environment`
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(redisUrl);
    } catch {
      throw new Error('RATE_LIMIT_REDIS_URL must be a valid rediss:// URL');
    }
    if (parsed.protocol !== 'rediss:') {
      throw new Error(`RATE_LIMIT_REDIS_URL must use TLS (rediss://) in ${environment}`);
    }
    return;
  }

  if (requireDistributed) {
    if (!redisUrl || !redisUrl.trim()) {
      throw new Error(
        `RATE_LIMIT_REDIS_URL is required when REQUIRE_DISTRIBUTED_RATE_LIMIT=true in '${environment}'`
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(redisUrl);
    } catch {
      throw new Error('RATE_LIMIT_REDIS_URL must be a valid redis:// or rediss:// URL');
    }
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error('RATE_LIMIT_REDIS_URL must use redis:// or rediss://');
    }
  }
}

function encodeRespCommand(parts: (string | number)[]): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${parts.length}\r\n`, 'utf8')];
  for (const part of parts) {
    const buf = Buffer.from(String(part), 'utf8');
    chunks.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'), buf, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(chunks);
}

function parseRespValue(
  buf: Buffer,
  offset = 0
): { value: unknown; nextOffset: number } | null {
  if (offset >= buf.length) return null;
  const prefix = String.fromCharCode(buf[offset]);
  const lineEnd = buf.indexOf('\r\n', offset);
  if (lineEnd === -1) return null;
  const line = buf.subarray(offset + 1, lineEnd).toString('utf8');

  if (prefix === '+' || prefix === ':') {
    return {
      value: prefix === ':' ? Number(line) : line,
      nextOffset: lineEnd + 2,
    };
  }
  if (prefix === '-') {
    throw new Error(line || 'Redis command error');
  }
  if (prefix === '$') {
    const len = Number(line);
    if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
    const end = lineEnd + 2 + len;
    if (buf.length < end + 2) return null;
    return {
      value: buf.subarray(lineEnd + 2, end).toString('utf8'),
      nextOffset: end + 2,
    };
  }
  if (prefix === '*') {
    const count = Number(line);
    if (count === -1) return { value: null, nextOffset: lineEnd + 2 };
    const items: unknown[] = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i++) {
      const parsed = parseRespValue(buf, cursor);
      if (!parsed) return null;
      items.push(parsed.value);
      cursor = parsed.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }
  throw new Error('Unexpected Redis RESP frame');
}

/**
 * Zero-dependency TLS/TCP RESP2 Redis client for atomic rate-limit EVAL commands.
 * Never logs connection URLs or passwords.
 */
export function createNodeRedisRateLimitClient(
  redisUrl: string,
  options: { connectTimeoutMs?: number; commandTimeoutMs?: number } = {}
): ManagedRedisRateLimitClient {
  const parsed = new URL(redisUrl);
  const useTls = parsed.protocol === 'rediss:';
  const host = parsed.hostname;
  const port = parsed.port ? Number(parsed.port) : useTls ? 6380 : 6379;
  const username = parsed.username ? decodeURIComponent(parsed.username) : '';
  const password = parsed.password ? decodeURIComponent(parsed.password) : '';
  const connectTimeoutMs = options.connectTimeoutMs ?? 3000;
  const commandTimeoutMs = options.commandTimeoutMs ?? 2000;

  let socket: net.Socket | tls.TLSSocket | null = null;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const destroySocket = () => {
    if (socket) {
      socket.destroy();
      socket = null;
    }
  };

  const sendRawCommand = (sock: net.Socket | tls.TLSSocket, parts: (string | number)[]): Promise<unknown> =>
    new Promise((resolve, reject) => {
      let rxBuf = Buffer.alloc(0);
      let settled = false;

      const cleanup = () => {
        sock.removeListener('data', onData);
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
        sock.setTimeout(0);
      };

      const fail = (err: Error) => {
        if (!settled) {
          settled = true;
          cleanup();
          destroySocket();
          reject(err);
        }
      };

      const onData = (chunk: Buffer) => {
        rxBuf = Buffer.concat([rxBuf, chunk]);
        try {
          const parsedFrame = parseRespValue(rxBuf, 0);
          if (parsedFrame) {
            settled = true;
            cleanup();
            resolve(parsedFrame.value);
          }
        } catch (err) {
          fail(err instanceof Error ? err : new Error('Redis protocol error'));
        }
      };

      const onError = (err: Error) => fail(err);
      const onClose = () => fail(new Error('Redis connection closed'));

      sock.setTimeout(commandTimeoutMs, () => fail(new Error('Redis command timed out')));
      sock.on('data', onData);
      sock.on('error', onError);
      sock.on('close', onClose);
      sock.write(encodeRespCommand(parts));
    });

  const ensureConnected = async (): Promise<net.Socket | tls.TLSSocket> => {
    if (closed) {
      throw new Error('Redis rate-limit client is closed');
    }
    if (socket && !socket.destroyed) {
      return socket;
    }

    const connected = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      let settled = false;
      const sock = useTls
        ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
        : net.connect({ host, port });

      const onReady = () => {
        if (!settled) {
          settled = true;
          sock.setTimeout(0);
          sock.removeListener('error', onError);
          resolve(sock);
        }
      };
      const onError = (err: Error) => {
        if (!settled) {
          settled = true;
          sock.destroy();
          reject(err);
        }
      };

      sock.setTimeout(connectTimeoutMs, () => onError(new Error('Redis connection timed out')));
      sock.once(useTls ? 'secureConnect' : 'connect', onReady);
      sock.once('error', onError);
    });

    socket = connected;
    if (password) {
      const authParts = username ? ['AUTH', username, password] : ['AUTH', password];
      await sendRawCommand(connected, authParts);
    }
    return connected;
  };

  return {
    eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<[number, number]> {
      const run = queue.then(async () => {
        const sock = await ensureConnected();
        const res = await sendRawCommand(sock, ['EVAL', script, numKeys, ...args]);
        if (!Array.isArray(res) || res.length < 2) {
          throw new Error('Unexpected Redis EVAL response');
        }
        return [Number(res[0]), Number(res[1])] as [number, number];
      });
      queue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    ping(): Promise<void> {
      const run = queue.then(async () => {
        const sock = await ensureConnected();
        const res = await sendRawCommand(sock, ['PING']);
        if (res !== 'PONG') {
          throw new Error('Unexpected Redis PING response');
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    async close(): Promise<void> {
      closed = true;
      if (socket && !socket.destroyed) {
        try {
          await sendRawCommand(socket, ['QUIT']);
        } catch {
          // Ignore errors during shutdown
        }
      }
      destroySocket();
    },
  };
}

export function incrStoreAsync(
  store: FastifyRateLimitStore,
  key: string
): Promise<RateLimitStoreResult> {
  return new Promise((resolve, reject) => {
    store.incr(key, (err, result) => {
      if (err) {
        reject(err);
        return;
      }
      if (!result) {
        reject(new RateLimitStoreUnavailableError());
        return;
      }
      resolve(result);
    });
  });
}

/**
 * Bounded in-memory FastifyRateLimitStore for local development/test only
 * when no Redis client is provided. Never used when rateLimitRedisClient is configured.
 */
export function createInMemoryRateLimitStore(
  options: { timeWindowMs?: number; maxKeys?: number } = {}
): FastifyRateLimitStore {
  const timeWindowMs = Math.max(1000, options.timeWindowMs ?? 60_000);
  const maxKeys = Math.max(100, options.maxKeys ?? 10_000);
  const entries = new Map<string, { current: number; expiresAt: number }>();

  const pruneExpired = (now: number) => {
    for (const [k, v] of entries) {
      if (v.expiresAt <= now) {
        entries.delete(k);
      }
    }
  };

  return {
    incr(key: string, cb: (err: Error | null, result?: RateLimitStoreResult) => void): void {
      const now = Date.now();
      const existing = entries.get(key);
      if (existing && existing.expiresAt > now) {
        existing.current += 1;
        cb(null, { current: existing.current, ttl: Math.max(1, existing.expiresAt - now) });
        return;
      }

      if (existing) {
        entries.delete(key);
      }
      if (entries.size >= maxKeys) {
        pruneExpired(now);
      }
      if (entries.size >= maxKeys) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) {
          entries.delete(oldestKey);
        }
      }

      entries.set(key, { current: 1, expiresAt: now + timeWindowMs });
      cb(null, { current: 1, ttl: timeWindowMs });
    },
    child(routeOptions: { timeWindow?: number }): FastifyRateLimitStore {
      const childWindow =
        typeof routeOptions.timeWindow === 'number' && routeOptions.timeWindow > 0
          ? routeOptions.timeWindow
          : timeWindowMs;
      return createInMemoryRateLimitStore({ timeWindowMs: childWindow, maxKeys });
    },
  };
}

export function resolveStableRoutePattern(req: FastifyRequest): string {
  const pattern = req.routeOptions?.url;
  return typeof pattern === 'string' && pattern.length > 0 ? pattern : '__unmatched__';
}

export function getAuthenticatedRateLimitRule(
  routePattern: string
): { actorMax: number; tenantMax: number } {
  if (routePattern.startsWith('/api/v1/ai/')) {
    return { actorMax: 30, tenantMax: 120 };
  }
  if (routePattern.startsWith('/api/v1/audit/verify')) {
    return { actorMax: 30, tenantMax: 120 };
  }
  if (routePattern.startsWith('/api/v1/analytics/reports/generate')) {
    return { actorMax: 20, tenantMax: 60 };
  }
  if (routePattern.startsWith('/api/v1/documents')) {
    return { actorMax: 60, tenantMax: 300 };
  }
  return { actorMax: 240, tenantMax: 1000 };
}

/**
 * Stage 2 post-authentication preHandler rate limiter.
 * Enforces per-actor and per-tenant aggregate limits using only server-verified req.authContext.
 */
export function createTenantActorRateLimitHook(options: {
  store: FastifyRateLimitStore;
}) {
  return async function enforceTenantActorRateLimit(
    req: FastifyRequest,
    reply: FastifyReply
  ): Promise<void> {
    if (reply.sent) {
      return;
    }

    const auth = req.authContext;
    if (!auth || !auth.organizationId || !auth.actorId) {
      reply.status(401).send({
        statusCode: 401,
        error: 'UNAUTHENTICATED',
        message: 'Authenticated tenant and actor context required',
      });
      return;
    }

    const routePattern = resolveStableRoutePattern(req);
    const { actorMax, tenantMax } = getAuthenticatedRateLimitRule(routePattern);
    const actorKey = `api:tenant:${auth.organizationId}:actor:${auth.actorId}:${routePattern}`;
    const tenantKey = `api:tenant:${auth.organizationId}:${routePattern}`;

    const actorRes = await incrStoreAsync(options.store, actorKey);
    const tenantRes = await incrStoreAsync(options.store, tenantKey);

    const remaining = Math.max(0, Math.min(actorMax - actorRes.current, tenantMax - tenantRes.current));
    const resetSec = Math.max(1, Math.ceil(Math.max(actorRes.ttl, tenantRes.ttl) / 1000));
    reply.header('X-RateLimit-Limit', String(actorMax));
    reply.header('X-RateLimit-Remaining', String(remaining));
    reply.header('X-RateLimit-Reset', String(resetSec));

    if (actorRes.current > actorMax || tenantRes.current > tenantMax) {
      const ttlMs = actorRes.current > actorMax ? actorRes.ttl : tenantRes.ttl;
      const retryAfterSec = Math.max(1, Math.ceil(ttlMs / 1000));
      reply.header('Retry-After', String(retryAfterSec));

      const err = new Error(
        `Too many API requests. Retry after ${retryAfterSec} seconds.`
      ) as Error & { statusCode?: number; code?: string };
      err.statusCode = 429;
      err.code = 'RATE_LIMITED';
      err.name = 'RATE_LIMITED';
      throw err;
    }
  };
}

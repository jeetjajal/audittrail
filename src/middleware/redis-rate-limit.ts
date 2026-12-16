import net from 'net';
import tls from 'tls';
import { AppEnvironment } from '../config';

export interface RedisRateLimitClient {
  eval(script: string, numKeys: number, ...args: (string | number)[]): Promise<[number, number]>;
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

export function validateDistributedRateLimitConfig(
  environment: AppEnvironment,
  redisUrl?: string,
  requireDistributed = false
): void {
  if ((environment === 'production' || environment === 'staging') && requireDistributed) {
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
    if ((environment === 'production' || environment === 'staging') && parsed.protocol !== 'rediss:') {
      throw new Error(`RATE_LIMIT_REDIS_URL must use TLS (rediss://) in ${environment}`);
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

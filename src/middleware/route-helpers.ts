import crypto from 'crypto';
import { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AuthServiceError, redactSensitiveData } from '../auth';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SafeDomainErrorMapping {
  status: number;
  code: string;
  message: string;
}

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function validateUuidOrReply(
  value: unknown,
  fieldName: string,
  reply: FastifyReply
): value is string {
  if (isValidUuid(value)) {
    return true;
  }

  reply.status(400).send({
    statusCode: 400,
    error: 'INVALID_INPUT',
    message: `${fieldName} must be a valid UUID`,
  });
  return false;
}

export function parseZodOrReply<T>(
  schema: z.ZodType<T>,
  input: unknown,
  reply: FastifyReply
): T | null {
  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return parsed.data;
  }

  const invalidFields = parsed.error.issues
    .map((issue) => (issue.path.length > 0 ? issue.path.join('.') : 'body'))
    .filter((field, index, list) => list.indexOf(field) === index)
    .slice(0, 10);

  reply.status(400).send({
    statusCode: 400,
    error: 'INVALID_INPUT',
    message:
      invalidFields.length > 0
        ? `Request payload failed validation for fields: ${invalidFields.join(', ')}`
        : 'Request payload failed validation',
  });
  return null;
}

export interface PaginationOptions {
  defaultLimit?: number;
  maxLimit?: number;
  maxOffset?: number;
}

export function parsePaginationOrReply(
  query: Record<string, unknown> | undefined,
  reply: FastifyReply,
  options: PaginationOptions = {}
): { limit: number; offset: number } | null {
  const defaultLimit = options.defaultLimit ?? 50;
  const maxLimit = options.maxLimit ?? 200;
  const maxOffset = options.maxOffset ?? 100000;

  let limit = defaultLimit;
  let offset = 0;

  if (query && query.limit !== undefined && String(query.limit).trim() !== '') {
    const rawLimit = String(query.limit).trim();
    if (!/^\d+$/.test(rawLimit)) {
      reply.status(400).send({
        statusCode: 400,
        error: 'INVALID_INPUT',
        message: `limit must be an integer between 1 and ${maxLimit}`,
      });
      return null;
    }
    const parsedLimit = Number(rawLimit);
    if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > maxLimit) {
      reply.status(400).send({
        statusCode: 400,
        error: 'INVALID_INPUT',
        message: `limit must be an integer between 1 and ${maxLimit}`,
      });
      return null;
    }
    limit = parsedLimit;
  }

  if (query && query.offset !== undefined && String(query.offset).trim() !== '') {
    const rawOffset = String(query.offset).trim();
    if (!/^\d+$/.test(rawOffset)) {
      reply.status(400).send({
        statusCode: 400,
        error: 'INVALID_INPUT',
        message: `offset must be an integer between 0 and ${maxOffset}`,
      });
      return null;
    }
    const parsedOffset = Number(rawOffset);
    if (!Number.isSafeInteger(parsedOffset) || parsedOffset < 0 || parsedOffset > maxOffset) {
      reply.status(400).send({
        statusCode: 400,
        error: 'INVALID_INPUT',
        message: `offset must be an integer between 0 and ${maxOffset}`,
      });
      return null;
    }
    offset = parsedOffset;
  }

  return { limit, offset };
}

export function getRequestSourceIp(req: FastifyRequest): string | undefined {
  return typeof req.ip === 'string' && req.ip.trim().length > 0 ? req.ip.trim() : undefined;
}

export function getRequestUserAgent(req: FastifyRequest): string | undefined {
  const header = req.headers['user-agent'];
  if (typeof header !== 'string' || header.trim().length === 0) {
    return undefined;
  }
  return header.trim().slice(0, 500);
}

export function getOrGenerateCorrelationId(req: FastifyRequest): string {
  return typeof req.correlationId === 'string' && req.correlationId.length > 0
    ? req.correlationId
    : crypto.randomUUID();
}

export function sendSafeDomainError(
  req: FastifyRequest,
  reply: FastifyReply,
  err: unknown,
  domainMap: Record<string, SafeDomainErrorMapping> = {},
  pgUniqueConflict?: SafeDomainErrorMapping
): FastifyReply {
  if (err instanceof AuthServiceError) {
    return reply.status(err.statusCode).send({
      statusCode: err.statusCode,
      error: err.code,
      message: err.statusCode >= 500 ? 'An internal authentication error occurred' : err.message,
    });
  }

  const errObj = err as { code?: unknown; message?: unknown; name?: unknown } | undefined;
  const errMessage = typeof errObj?.message === 'string' ? errObj.message : '';
  const errCode = typeof errObj?.code === 'string' ? errObj.code : '';

  if (errMessage && Object.prototype.hasOwnProperty.call(domainMap, errMessage)) {
    const mapped = domainMap[errMessage];
    return reply.status(mapped.status).send({
      statusCode: mapped.status,
      error: mapped.code,
      message: mapped.message,
    });
  }

  if (errCode === '23505' && pgUniqueConflict) {
    return reply.status(pgUniqueConflict.status).send({
      statusCode: pgUniqueConflict.status,
      error: pgUniqueConflict.code,
      message: pgUniqueConflict.message,
    });
  }

  req.log.error(
    {
      event: 'DOMAIN_REQUEST_FAILED',
      errName: typeof errObj?.name === 'string' ? errObj.name : 'Error',
      errCode: errCode || 'INTERNAL_ERROR',
      errMessage: redactSensitiveData(errMessage || 'Unexpected failure'),
      correlationId: req.correlationId,
    },
    'Domain request failed'
  );

  return reply.status(500).send({
    statusCode: 500,
    error: 'INTERNAL_SERVER_ERROR',
    message: 'An unexpected internal error occurred',
  });
}

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import express from 'express';
import { parse as secureJsonParse } from 'secure-json-parse';

/**
 * How a service reads `application/json` bodies, as it did under Fastify (docs/design/nestjs-migration.md, section 3.3):
 * - `strict`: Fastify's own parser. An empty body is a 400 (`FST_ERR_CTP_EMPTY_JSON_BODY`), malformed JSON or a
 *   `__proto__` / `constructor.prototype` key is a 400 (`FST_ERR_CTP_INVALID_JSON_BODY`).
 * - `lenient`: order-service's parser. An empty body is `{}` (a cancel sends none), malformed JSON is a 400 with
 *   V8's `JSON.parse` message and no `code`.
 */
export type JsonBodyMode = 'strict' | 'lenient';

/** Fastify's default body limit, 1 MiB. */
const BODY_LIMIT = 1024 * 1024;

/** Methods Fastify reads a body for. GET, HEAD and the rest ignore one. */
const BODY_METHODS = new Set(['DELETE', 'OPTIONS', 'PATCH', 'PUT', 'POST']);

/** An error `HttpErrorFilter` sends as Fastify's `{ statusCode, code?, error, message }`. */
const httpError = (statusCode: number, message: string, code?: string) => Object.assign(new Error(message), { statusCode, ...(code ? { code } : {}) });

const unsupportedMediaType = () => httpError(415, 'Unsupported Media Type', 'FST_ERR_CTP_INVALID_MEDIA_TYPE');
const tooLarge = () => httpError(413, 'Request body is too large', 'FST_ERR_CTP_BODY_TOO_LARGE');

/** The media type alone, lower case: `application/json; charset=utf-8` is `application/json`. */
const mediaType = (contentType: string) => contentType.split(';')[0]!.trim().toLowerCase();

const readRaw = express.raw({ type: () => true, limit: BODY_LIMIT });

function parseJson(text: string, mode: JsonBodyMode): unknown {
  if (mode === 'lenient') {
    if (text === '') return {};
    try {
      return JSON.parse(text);
    } catch (err) {
      throw Object.assign(err as Error, { statusCode: 400 });
    }
  }
  if (text === '') throw httpError(400, "Body cannot be empty when content-type is set to 'application/json'", 'FST_ERR_CTP_EMPTY_JSON_BODY');
  try {
    return secureJsonParse(text, undefined, { protoAction: 'error', constructorAction: 'error' });
  } catch {
    throw httpError(400, "Body is not valid JSON but content-type is set to 'application/json'", 'FST_ERR_CTP_INVALID_JSON_BODY');
  }
}

/**
 * Reads request bodies the way Fastify does: only for methods that carry one; no `Content-Type` is fine only with no
 * body; `application/json` is parsed per `mode`; `text/plain` reaches the route as a string; any other type is a 415;
 * more than 1 MiB is a 413. Errors go to `HttpErrorFilter`.
 */
export function fastifyBody(mode: JsonBodyMode): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    req.body = undefined;
    if (!BODY_METHODS.has(req.method)) return next();

    const contentType = req.headers['content-type'];
    if (contentType === undefined) {
      const length = req.headers['content-length'];
      const empty = req.headers['transfer-encoding'] === undefined && (length === undefined || length === '0');
      return next(empty ? undefined : unsupportedMediaType());
    }
    const type = mediaType(contentType);
    if (type !== 'application/json' && type !== 'text/plain') return next(unsupportedMediaType());

    readRaw(req, res, (err?: unknown) => {
      if (err) return next((err as { type?: string }).type === 'entity.too.large' ? tooLarge() : err);
      const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
      try {
        req.body = type === 'text/plain' ? text : parseJson(text, mode);
        next();
      } catch (parseErr) {
        next(parseErr);
      }
    });
  };
}

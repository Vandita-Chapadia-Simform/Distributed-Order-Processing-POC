import { STATUS_CODES } from 'node:http';
import { Catch, HttpException, NotFoundException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Request, Response } from 'express';

/**
 * A response a route or pipe decided on: sent as is, with no framework wrapping. Thrown, for example, by
 * `ZodValidationPipe` with `{ error: 'invalid_request', issues }`.
 */
export class ReplyError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`HTTP ${status}`);
  }
}

/** Nest's own "no route" exception carries this message; a route may throw a NotFoundException of its own. */
const NO_ROUTE = /^Cannot [A-Z]+ /;

const statusOf = (err: unknown): number | undefined => {
  const status = (err as { statusCode?: unknown; status?: unknown } | null)?.statusCode ?? (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 600 ? status : undefined;
};

/** Fastify's error body: `statusCode`, then `code` when the error has one, then `error` and `message`. */
const fastifyErrorBody = (status: number, err: unknown, message: string) => {
  const code = (err as { code?: unknown } | null)?.code;
  return { statusCode: status, ...(typeof code === 'string' ? { code } : {}), error: STATUS_CODES[status] ?? 'Error', message };
};

/**
 * Sends errors with the bodies Fastify sends today (docs/design/nestjs-migration.md, section 3.3):
 * `ReplyError` as given, an unmatched route as `Route GET:/x not found`, anything else as Fastify's
 * `{ statusCode, code?, error, message }` with the error's own status, or 500.
 */
@Catch()
export class HttpErrorFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    if (err instanceof ReplyError) {
      res.status(err.status).json(err.body);
      return;
    }
    if (err instanceof NotFoundException && NO_ROUTE.test(err.message)) {
      res.status(404).json({ message: `Route ${req.method}:${req.originalUrl} not found`, error: 'Not Found', statusCode: 404 });
      return;
    }
    const status = err instanceof HttpException ? err.getStatus() : (statusOf(err) ?? 500);
    const message = err instanceof Error ? err.message : String(err);
    res.status(status).json(fastifyErrorBody(status, err, message));
  }
}

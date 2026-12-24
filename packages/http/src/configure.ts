import type { DynamicModule, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { HttpErrorFilter } from './errors';

/** `application/json`, with or without parameters such as a charset. */
const isJson = (contentType: string | undefined) => contentType?.split(';')[0]?.trim().toLowerCase() === 'application/json';

/**
 * order-service's JSON body rule under Fastify: an empty body is `{}` (a cancel sends none), malformed JSON is a 400
 * whose message is V8's `JSON.parse` message. The error carries `statusCode`, so `HttpErrorFilter` sends Fastify's body.
 */
function parseJson(req: Request, _res: Response, next: NextFunction): void {
  if (!isJson(req.headers['content-type'])) return next();
  // body-parser leaves an empty body undefined; Fastify handed the parser ''.
  const text = typeof req.body === 'string' ? req.body : '';
  try {
    req.body = text === '' ? {} : JSON.parse(text);
    next();
  } catch (err) {
    next(Object.assign(err as Error, { statusCode: 400 }));
  }
}

/**
 * The HTTP setup every Nest service shares, so its responses match Fastify's: JSON bodies parsed as above, errors
 * through `HttpErrorFilter`, and no `X-Powered-By`. The app must be created with `bodyParser: false`
 * (`createHttpApp` does), so Nest's own JSON parser does not run first.
 */
export function configureHttp(app: NestExpressApplication): NestExpressApplication {
  app.disable('x-powered-by');
  app.use(express.text({ type: 'application/json', limit: '1mb' }), parseJson);
  app.useGlobalFilters(new HttpErrorFilter());
  return app;
}

/** A Nest application on Express with the shared HTTP setup, not yet listening. `init()` or `listen()` it. */
export async function createHttpApp(module: Type | DynamicModule): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(module, { bodyParser: false, logger: false, abortOnError: false });
  return configureHttp(app);
}

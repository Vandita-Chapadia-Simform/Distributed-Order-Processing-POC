import type { DynamicModule, Type } from '@nestjs/common';
import { NotFoundException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { fastifyBody, type JsonBodyMode } from './body';
import { HttpErrorFilter } from './errors';

export interface HttpOptions {
  /** How `application/json` bodies are read: `lenient` for order-service, `strict` (Fastify's parser) elsewhere. */
  json?: JsonBodyMode;
}

/** Fastify registers no OPTIONS handlers, so OPTIONS is a 404 like any unmatched route; Express would answer it. */
function noOptions(req: Request, _res: Response, next: NextFunction): void {
  next(req.method === 'OPTIONS' ? new NotFoundException(`Cannot OPTIONS ${req.originalUrl}`) : undefined);
}

/**
 * The HTTP setup every Nest service shares, so its responses match Fastify's (docs/design/nestjs-migration.md,
 * section 3.3): OPTIONS as 404, Fastify's body parsing (`fastifyBody`), errors through `HttpErrorFilter`, and no
 * `X-Powered-By`. Call it before `init()`. Use `createHttpApp`, which also makes paths strict and case-sensitive and
 * turns off Nest's own body parsers; both have to happen when the app is created.
 */
export function configureHttp(app: NestExpressApplication, { json = 'strict' }: HttpOptions = {}): NestExpressApplication {
  app.disable('x-powered-by');
  app.use(noOptions, fastifyBody(json));
  app.useGlobalFilters(new HttpErrorFilter());
  return app;
}

/** A Nest application on Express with the shared HTTP setup, not yet listening. `init()` or `listen()` it. */
export async function createHttpApp(module: Type | DynamicModule, options: HttpOptions = {}): Promise<NestExpressApplication> {
  // Express reads its routing settings once, when it builds its router, and Nest builds it during `create`.
  const instance = express();
  instance.set('strict routing', true);
  instance.set('case sensitive routing', true);
  // Only errors: Nest catches a failing lifecycle hook, logs it through Logger and carries on shutting down, so with
  // `logger: false` that failure would vanish. Startup and routing messages stay quiet.
  const app = await NestFactory.create<NestExpressApplication>(module, new ExpressAdapter(instance), {
    bodyParser: false,
    logger: ['error', 'fatal'],
    abortOnError: false,
  });
  return configureHttp(app, options);
}

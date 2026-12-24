import type { INestApplication } from '@nestjs/common';
import inject, { type InjectOptions, type Response } from 'light-my-request';

/** A Nest application under test, driven like Fastify's `app.inject`, so existing assertions keep working. */
export interface TestApp {
  /** The same options and response as Fastify's `inject` (the same library, light-my-request, does both). */
  inject(options: InjectOptions): Promise<Response>;
  close(): Promise<void>;
  /** The Nest application itself, for anything beyond HTTP. */
  app: INestApplication;
}

/**
 * Initializes `app` (as `buildApp` returns it, built or still building) and drives it in-process. A test that moves
 * from Fastify changes only the line that builds the app: `const app = await createTestApp(buildApp(options))`.
 */
export async function createTestApp(app: INestApplication | Promise<INestApplication>): Promise<TestApp> {
  const nest = await app;
  await nest.init();
  const handler = nest.getHttpAdapter().getInstance();
  return {
    inject: (options) => inject(handler, options),
    close: () => nest.close(),
    app: nest,
  };
}

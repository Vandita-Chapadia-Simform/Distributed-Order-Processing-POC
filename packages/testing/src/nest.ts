import type { INestApplication } from '@nestjs/common';
import inject, { type InjectOptions, type Response } from 'light-my-request';

/** A Nest application under test, driven with an `inject` call (the one Fastify had, so the tests written for it carried over). */
export interface TestApp {
  /** light-my-request's options and response, the same library behind Fastify's `inject`. */
  inject(options: InjectOptions): Promise<Response>;
  close(): Promise<void>;
  /** The Nest application itself, for anything beyond HTTP. */
  app: INestApplication;
}

/**
 * Initializes `app` (as `buildApp` returns it, built or still building) and drives it in-process:
 * `const app = await createTestApp(buildApp(options))`.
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

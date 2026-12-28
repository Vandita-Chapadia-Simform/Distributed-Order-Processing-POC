import { setupDocs } from '@dop/docs';
import { createHttpApp } from '@dop/http';
import type { Rabbit } from '@dop/messaging';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Redis } from 'ioredis';
import { AppModule } from './app.module';
import type { Ops } from './ops';

/**
 * What `main.ts` has already started, handed to Nest to close after HTTP (plan section 2.4; `shutdownPlan` in
 * ./shutdown.ts holds the order). Each part is typed as only what shutdown calls on it.
 */
export interface OpsRuntime {
  ops: Pick<Ops, 'close'>;
  rabbit: Pick<Rabbit, 'close'>;
  redis: Pick<Redis, 'disconnect'>;
  bullConnection: Pick<Redis, 'disconnect'>;
}

export interface AppOptions {
  serviceName: string;
  /** The Operator's tools. Without them only `/health` is registered. */
  ops?: Ops;
  /**
   * What the app closes on shutdown. Separate from `ops`, which the routes only call: tests pass that and close it
   * themselves, and leave this out.
   */
  runtime?: OpsRuntime;
}

/** The service's Nest application, not yet listening: `main.ts` listens, tests drive it through `createTestApp`. */
export async function buildApp(options: AppOptions): Promise<NestExpressApplication> {
  const app = await createHttpApp(AppModule.register(options));
  setupDocs(app, 'ops-api');
  return app;
}

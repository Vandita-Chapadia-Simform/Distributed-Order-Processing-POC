import type { SendEmailJob } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { setupDocs } from '@dop/docs';
import { createHttpApp } from '@dop/http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { AppModule } from './app.module';
import type { RunningNotifier } from './notifier';

/**
 * What `main.ts` has already started, handed to Nest to shut down in plan section 2.4's order (`shutdownPlan` in
 * ./shutdown.ts holds the order). Each part is typed as only what shutdown calls on it.
 */
export interface NotificationRuntime {
  notifier: Pick<RunningNotifier, 'stop'>;
  worker: Pick<Worker<SendEmailJob>, 'close'>;
  queue: Pick<Queue<SendEmailJob>, 'close'>;
  pool: Pick<Pool, 'end'>;
  streamRedis: Pick<Redis, 'disconnect'>;
  bullConnection: Pick<Redis, 'disconnect'>;
}

export interface AppOptions {
  serviceName: string;
  /** The service's database, only read by the routes: whoever passes it closes it. Without it the read routes are not registered. */
  pool?: Pool;
  /** The running Stream consumer: the health check reports when it is stuck. */
  notifier?: Pick<RunningNotifier, 'stuck'>;
  /** Tests of the HTTP surface leave it out; then the app owns nothing to close. */
  runtime?: NotificationRuntime;
}

/** The service's Nest application, not yet listening: `main.ts` listens, tests drive it through `createTestApp`. */
export async function buildApp(options: AppOptions): Promise<NestExpressApplication> {
  const app = await createHttpApp(AppModule.register(options));
  setupDocs(app, 'notification-service');
  return app;
}

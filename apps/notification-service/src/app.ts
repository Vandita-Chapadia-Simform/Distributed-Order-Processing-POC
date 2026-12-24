import type { SendEmailJob } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { setupDocs } from '@dop/docs';
import { createHttpApp } from '@dop/http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { AppModule } from './app.module';
import type { RunningNotifier } from './notifier';

/** What `main.ts` has already started, handed to Nest to shut down in plan section 2.4's order. */
export interface NotificationRuntime {
  /** Stopped first: the Stream consumer, so no new email jobs are queued. */
  notifier: RunningNotifier;
  /** Closed second: the BullMQ worker finishes the send in flight. */
  worker: Pick<Worker<SendEmailJob>, 'close'>;
  /** Closed third, still before the HTTP server closes. */
  queue: Pick<Queue<SendEmailJob>, 'close'>;
  /** Ended after the HTTP server closes, then both Redis connections disconnect. */
  pool: Pool;
  streamRedis: Pick<Redis, 'disconnect'>;
  bullConnection: Pick<Redis, 'disconnect'>;
}

export interface AppOptions {
  serviceName: string;
  /** Tests of the HTTP surface leave it out; then the app owns nothing to close. */
  runtime?: NotificationRuntime;
}

/** The service's Nest application, not yet listening: `main.ts` listens, tests drive it through `createTestApp`. */
export async function buildApp(options: AppOptions): Promise<NestExpressApplication> {
  const app = await createHttpApp(AppModule.register(options));
  setupDocs(app, 'notification-service');
  return app;
}

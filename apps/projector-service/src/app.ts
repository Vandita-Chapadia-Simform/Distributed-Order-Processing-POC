import type { Pool } from '@dop/db';
import { setupDocs } from '@dop/docs';
import { createHttpApp } from '@dop/http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Redis } from 'ioredis';
import { AppModule } from './app.module';
import type { RunningProjector } from './projection';

/**
 * What `main.ts` has already started, handed to Nest to shut down in plan section 2.4's order (`shutdownPlan` in
 * ./shutdown.ts holds the order). Each part is typed as only what shutdown calls on it.
 */
export interface ProjectorRuntime {
  projectors: Pick<RunningProjector, 'stop'>[];
  pool: Pick<Pool, 'end'>;
  redis: Pick<Redis, 'disconnect'>;
  analyticsRedis: Pick<Redis, 'disconnect'>;
}

export interface AppOptions {
  serviceName: string;
  /** The read model database. Without it the order and customer routes are not registered. */
  pool?: Pool;
  /** The running read models: their health and rebuilds are served from here. */
  projectors?: RunningProjector[];
  /**
   * What the app closes on shutdown. Separate from `pool` and `projectors`, which the routes only read: tests pass
   * those and close them themselves, and leave this out.
   */
  runtime?: ProjectorRuntime;
}

/** The service's Nest application, not yet listening: `main.ts` listens, tests drive it through `createTestApp`. */
export async function buildApp(options: AppOptions): Promise<NestExpressApplication> {
  const app = await createHttpApp(AppModule.register(options));
  setupDocs(app, 'projector-service');
  return app;
}

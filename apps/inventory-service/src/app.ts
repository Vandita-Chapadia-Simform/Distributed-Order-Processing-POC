import type { Pool } from '@dop/db';
import { setupDocs } from '@dop/docs';
import { createHttpApp } from '@dop/http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import type { RunningInventory } from './inventory';

/** What `main.ts` has already started, handed to Nest to shut down in plan section 2.4's order. */
export interface InventoryRuntime {
  /** The running consumer and relay; stopped before the HTTP server closes. */
  inventory: Pick<RunningInventory, 'stop'>;
  /** Ended after the HTTP server closes. */
  pool: Pick<Pool, 'end'>;
}

export interface AppOptions {
  serviceName: string;
  /** The service's database, only read by the routes: whoever passes it closes it. Without it the read routes are not registered. */
  pool?: Pool;
  /** Tests of the HTTP surface leave it out; then the app owns nothing to close. */
  runtime?: InventoryRuntime;
}

/** The service's Nest application, not yet listening: `main.ts` listens, tests drive it through `createTestApp`. */
export async function buildApp(options: AppOptions): Promise<NestExpressApplication> {
  const app = await createHttpApp(AppModule.register(options));
  setupDocs(app, 'inventory-service');
  return app;
}

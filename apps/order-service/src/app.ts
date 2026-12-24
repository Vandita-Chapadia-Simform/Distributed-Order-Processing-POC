import type { EventEnvelope } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { setupDocs } from '@dop/docs';
import { createHttpApp } from '@dop/http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Redis } from 'ioredis';
import { AppModule } from './app.module';
import type { CancelOrderUseCase } from './cancel-order';
import type { PlaceOrderUseCase } from './place-order';
import type { RunningOrderRuntime } from './runtime';

/**
 * What `main.ts` has already started, handed to Nest to shut down in plan section 2.4's order (`OrderLifecycle`
 * holds the order). Each part is typed as only what shutdown calls on it.
 */
export interface OrderServiceRuntime {
  order: Pick<RunningOrderRuntime, 'stop'>;
  pool: Pick<Pool, 'end'>;
  redis: Pick<Redis, 'disconnect'>;
  bullConnection: Pick<Redis, 'disconnect'>;
}

export interface AppOptions {
  serviceName: string;
  placeOrder?: PlaceOrderUseCase;
  cancelOrder?: CancelOrderUseCase;
  /** Reads the raw event stream of an order; enables `GET /admin/orders/:id/events`. */
  readEvents?: (orderId: string) => Promise<EventEnvelope[]>;
  /** What the app closes on shutdown. Tests pass use cases and leave this out. */
  runtime?: OrderServiceRuntime;
}

/**
 * The service's Nest application, not yet listening: `main.ts` listens, tests drive it through `createTestApp`.
 * order-service keeps its own JSON parsing: an empty body is `{}` (a cancel needs none), a parse error has V8's message.
 */
export async function buildApp(options: AppOptions): Promise<NestExpressApplication> {
  const app = await createHttpApp(AppModule.register(options), { json: 'lenient' });
  setupDocs(app, 'order-service');
  return app;
}

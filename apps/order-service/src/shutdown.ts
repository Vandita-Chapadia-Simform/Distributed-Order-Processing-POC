import type { ShutdownPlan } from '@dop/http';
import type { OrderServiceRuntime } from './app';

/** The service's shutdown order (docs/design/nestjs-migration.md, section 2.4): the runtime (outbox relay, reply consumer, Payment deadline worker) stops before the HTTP server closes; the pool and both Redis connections close after it. */
export const shutdownPlan = (runtime: OrderServiceRuntime): ShutdownPlan => ({
    beforeHttp: { runtime: () => runtime.order.stop() },
    afterHttp: { pool: () => runtime.pool.end(), redis: () => runtime.redis.disconnect(), bullConnection: () => runtime.bullConnection.disconnect() },
});

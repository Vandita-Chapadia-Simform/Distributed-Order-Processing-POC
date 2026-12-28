import type { ShutdownPlan } from '@dop/http';
import type { NotificationRuntime } from './app';

/** The service's shutdown order (docs/design/nestjs-migration.md, section 2.4): the stream consumer, then the email worker, then the queue stop before the HTTP server closes; the pool and both Redis connections close after it. */
export const shutdownPlan = (runtime: NotificationRuntime): ShutdownPlan => ({
    beforeHttp: { notifier: () => runtime.notifier.stop(), worker: () => runtime.worker.close(), queue: () => runtime.queue.close() },
    afterHttp: { pool: () => runtime.pool.end(), streamRedis: () => runtime.streamRedis.disconnect(), bullConnection: () => runtime.bullConnection.disconnect() },
});

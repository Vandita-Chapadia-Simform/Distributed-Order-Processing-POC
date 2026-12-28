import type { ShutdownPlan } from '@dop/http';
import type { OpsRuntime } from './app';

/** The service's shutdown order (docs/design/nestjs-migration.md, section 2.4): ops-api closes HTTP first, so all of its cleanup runs after it: ops, then RabbitMQ, then both Redis connections. */
export const shutdownPlan = (runtime: OpsRuntime): ShutdownPlan => ({
    afterHttp: { ops: () => runtime.ops.close(), rabbit: () => runtime.rabbit.close(), redis: () => runtime.redis.disconnect(), bullConnection: () => runtime.bullConnection.disconnect() },
});

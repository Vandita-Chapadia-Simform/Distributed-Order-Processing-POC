import type { ShutdownPlan } from '@dop/http';
import type { ProjectorRuntime } from './app';

/** The service's shutdown order (docs/design/nestjs-migration.md, section 2.4): every projector stops (together) before the HTTP server closes; the pool and both Redis connections close after it. */
export const shutdownPlan = (runtime: ProjectorRuntime): ShutdownPlan => ({
    beforeHttp: { projectors: () => Promise.all(runtime.projectors.map((p) => p.stop())) },
    afterHttp: { pool: () => runtime.pool.end(), redis: () => runtime.redis.disconnect(), analyticsRedis: () => runtime.analyticsRedis.disconnect() },
});

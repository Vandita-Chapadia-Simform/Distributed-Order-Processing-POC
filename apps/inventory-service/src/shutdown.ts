import type { ShutdownPlan } from '@dop/http';
import type { InventoryRuntime } from './app';

/** The service's shutdown order (docs/design/nestjs-migration.md, section 2.4): the consumer and relay stop before the HTTP server closes; the pool ends after it. */
export const shutdownPlan = (runtime: InventoryRuntime): ShutdownPlan => ({
    beforeHttp: { inventory: () => runtime.inventory.stop() },
    afterHttp: { pool: () => runtime.pool.end() },
});

import type { ShutdownPlan } from '@dop/http';
import type { PaymentRuntime } from './app';

/** The service's shutdown order (docs/design/nestjs-migration.md, section 2.4): the consumer, settler and relay stop before the HTTP server closes; the pool ends after it. */
export const shutdownPlan = (runtime: PaymentRuntime): ShutdownPlan => ({
    beforeHttp: { payment: () => runtime.payment.stop() },
    afterHttp: { pool: () => runtime.pool.end() },
});

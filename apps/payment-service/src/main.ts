import 'reflect-metadata';
import { loadConfig } from '@dop/config';
import { createPool, migrate } from '@dop/db';
import { connectRabbit, parseRetryDelays, systemTopology } from '@dop/messaging';
import { z } from 'zod';
import { buildApp } from './app';
import { paymentMigrations } from './migrations';
import { startPayment } from './payment';
import { assertFlakyCanSucceed, DEFAULT_FLAKY_FAILURES, DEFAULT_TIMEOUT_REPLY_MS, mockProvider } from './provider';

const config = loadConfig(
  z.object({
    PORT: z.coerce.number().int().positive().default(3004),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().min(1),
    AMQP_URL: z.string().min(1),
    RETRY_DELAYS_MS: z.string().optional(),
    /** How many delivery attempts of a `flaky` charge fail before it succeeds. */
    FLAKY_FAILURES: z.coerce.number().int().nonnegative().default(DEFAULT_FLAKY_FAILURES),
    /** How long a `timeout` charge takes to succeed; the order's Payment deadline should be shorter. */
    TIMEOUT_REPLY_MS: z.coerce.number().int().positive().default(DEFAULT_TIMEOUT_REPLY_MS),
  }),
);

/** Without RabbitMQ this service can neither consume nor publish: exit so the orchestrator restarts it. */
const exitOnLostBroker = (err: Error) => {
  console.error('lost RabbitMQ, exiting:', err);
  process.exit(1);
};

const retryDelaysMs = parseRetryDelays(config.RETRY_DELAYS_MS);
assertFlakyCanSucceed(config.FLAKY_FAILURES, retryDelaysMs.length);

const pool = createPool(config.DATABASE_URL);
const applied = await migrate(pool, paymentMigrations());
if (applied.length > 0) console.log(`payment-service applied migrations: ${applied.join(', ')}`);

const payment = await startPayment({
  pool,
  rabbit: await connectRabbit(config.AMQP_URL, { onLost: exitOnLostBroker }),
  topology: systemTopology({ retryDelaysMs }),
  provider: mockProvider({ flakyFailures: config.FLAKY_FAILURES, timeoutReplyMs: config.TIMEOUT_REPLY_MS }),
  onError: (err) => console.error('outbox relay error:', err),
  onLost: exitOnLostBroker,
});

const app = await buildApp({ serviceName: 'payment-service', runtime: { payment, pool } });
// On SIGTERM or SIGINT, app.close() stops the runtime, closes HTTP and ends the pool (PaymentLifecycle), then exits 0.
app.enableShutdownHooks(['SIGTERM', 'SIGINT'], { useProcessExit: true });

await app.listen(config.PORT, config.HOST);
console.log(`payment-service listening on ${config.HOST}:${config.PORT}`);

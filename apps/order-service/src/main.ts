import 'reflect-metadata';
import { ORDER_EVENTS_STREAM } from '@dop/contracts';
import { loadConfig } from '@dop/config';
import { createPool, migrate } from '@dop/db';
import { connectRabbit, parseRetryDelays, systemTopology } from '@dop/messaging';
import { publishEvent } from '@dop/streams';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { closeOnSignals } from '@dop/http';
import { buildApp } from './app';
import { seedCatalogue } from './domain/catalogue';
import { readStream } from './eventstore';
import { orderMigrations } from './migrations';
import { createCancelOrder } from './cancel-order';
import { createPlaceOrder } from './place-order';
import { startOrderRuntime } from './runtime';

const config = loadConfig(
  z.object({
    PORT: z.coerce.number().int().positive().default(3001),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    AMQP_URL: z.string().min(1),
    RETRY_DELAYS_MS: z.string().optional(),
    OUTBOX_POLL_MS: z.coerce.number().int().positive().default(200),
    /** How long a payment may take to answer before its order expires. */
    PAYMENT_DEADLINE_MS: z.coerce.number().int().positive().default(30_000),
    /** How long a stock reservation may take to be answered. Longer than the retry tiers together (42 s), so a retry can still save the order. */
    RESERVATION_DEADLINE_MS: z.coerce.number().int().positive().default(60_000),
  }),
);

/** Without RabbitMQ this service can neither consume nor publish: exit so the orchestrator restarts it. */
const exitOnLostBroker = (err: Error) => {
  console.error('lost RabbitMQ, exiting:', err);
  process.exit(1);
};

const pool = createPool(config.DATABASE_URL);
const redis = new Redis(config.REDIS_URL);
// BullMQ blocks on its connection, so it needs one that never gives up on a request.
const bullConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });

const applied = await migrate(pool, orderMigrations());
if (applied.length > 0) console.log(`order-service applied migrations: ${applied.join(', ')}`);

const runtime = await startOrderRuntime({
  pool,
  rabbit: await connectRabbit(config.AMQP_URL, { onLost: exitOnLostBroker }),
  topology: systemTopology({ retryDelaysMs: parseRetryDelays(config.RETRY_DELAYS_MS) }),
  streamPublisher: (row) =>
    publishEvent(redis, ORDER_EVENTS_STREAM, row.message as Parameters<typeof publishEvent>[2]).then(() => undefined),
  bullConnection,
  paymentDeadlineMs: config.PAYMENT_DEADLINE_MS,
  reservationDeadlineMs: config.RESERVATION_DEADLINE_MS,
  relayPollMs: config.OUTBOX_POLL_MS,
  onError: (err) => console.error('order runtime error:', err),
  onLost: exitOnLostBroker,
});

const app = await buildApp({
  serviceName: 'order-service',
  placeOrder: createPlaceOrder({ pool, catalogue: seedCatalogue }),
  cancelOrder: createCancelOrder({ pool, catalogue: seedCatalogue }),
  readEvents: (orderId) => readStream(pool, orderId),
  runtime: { order: runtime, pool, redis, bullConnection },
});
// On SIGTERM or SIGINT, close the app in the order `shutdownPlan` gives (./shutdown.ts); exit 1 if a step failed, else 0.
closeOnSignals(app);

await app.listen(config.PORT, config.HOST);
console.log(`order-service listening on ${config.HOST}:${config.PORT}`);

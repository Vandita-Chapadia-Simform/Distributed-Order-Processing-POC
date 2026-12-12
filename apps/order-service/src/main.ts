import { ORDER_EVENTS_STREAM } from '@dop/contracts';
import { loadConfig } from '@dop/config';
import { createPool, migrate } from '@dop/db';
import { createRelay } from '@dop/outbox';
import { publishEvent } from '@dop/streams';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { buildApp } from './app';
import { seedCatalogue } from './domain/catalogue';
import { orderMigrations } from './migrations';
import { createPlaceOrder } from './place-order';

const config = loadConfig(
  z.object({
    PORT: z.coerce.number().int().positive().default(3001),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    OUTBOX_POLL_MS: z.coerce.number().int().positive().default(200),
  }),
);

const pool = createPool(config.DATABASE_URL);
const redis = new Redis(config.REDIS_URL);

const applied = await migrate(pool, orderMigrations());
if (applied.length > 0) console.log(`order-service applied migrations: ${applied.join(', ')}`);

// Exactly one relay per service: a second instance would break per-stream ordering.
const relay = createRelay({
  pool,
  pollMs: config.OUTBOX_POLL_MS,
  publishers: {
    stream: (row) => publishEvent(redis, ORDER_EVENTS_STREAM, row.message as Parameters<typeof publishEvent>[2]).then(() => undefined),
  },
  onError: (err) => console.error('outbox relay error:', err),
});
relay.start();

const app = buildApp({ serviceName: 'order-service', placeOrder: createPlaceOrder({ pool, catalogue: seedCatalogue }) });

const shutdown = async () => {
  await relay.stop();
  await app.close();
  await pool.end();
  redis.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
console.log(`order-service listening on ${config.HOST}:${config.PORT}`);

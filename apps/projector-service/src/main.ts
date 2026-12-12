import { ORDER_EVENTS_STREAM } from '@dop/contracts';
import { loadConfig } from '@dop/config';
import { createPool, migrate } from '@dop/db';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { buildApp } from './app';
import { projectorMigrations } from './migrations';
import { startProjector } from './projection';

const config = loadConfig(
  z.object({
    PORT: z.coerce.number().int().positive().default(3002),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
  }),
);

const pool = createPool(config.DATABASE_URL);
const redis = new Redis(config.REDIS_URL);

const applied = await migrate(pool, projectorMigrations());
if (applied.length > 0) console.log(`projector-service applied migrations: ${applied.join(', ')}`);

const projector = await startProjector({
  pool,
  redis,
  stream: ORDER_EVENTS_STREAM,
  group: 'projector',
  consumer: `projector-${process.pid}`,
  onError: (err) => console.error('projector error:', err),
});
// A halted consumer (for example a gap) must not keep serving stale reads silently.
projector.done.catch(() => process.exit(1));

const app = buildApp({ serviceName: 'projector-service', pool });

const shutdown = async () => {
  await projector.stop();
  await app.close();
  await pool.end();
  redis.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
console.log(`projector-service listening on ${config.HOST}:${config.PORT}`);

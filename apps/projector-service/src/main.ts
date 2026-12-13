import { ORDER_EVENTS_STREAM } from '@dop/contracts';
import { loadConfig } from '@dop/config';
import { createPool, migrate } from '@dop/db';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { buildApp } from './app';
import { projectorMigrations } from './migrations';
import { analyticsModel } from './analytics';
import { startProjector, summaryModel, type RunningProjector } from './projection';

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
const analyticsRedis = new Redis(config.REDIS_URL);

function alert(err: unknown) {
  console.error(err instanceof Error && err.name === 'GapError' ? `ALERT projector halted: ${err.message}` : 'projector error:', err);
}

const applied = await migrate(pool, projectorMigrations());
if (applied.length > 0) console.log(`projector-service applied migrations: ${applied.join(', ')}`);

/** Each read model has its own consumer group and its own connection: blocking reads hold it. */
const projectors: RunningProjector[] = [
  await startProjector({ pool, redis, stream: ORDER_EVENTS_STREAM, group: 'projector', consumer: `projector-${process.pid}`, model: summaryModel, onError: alert }),
  await startProjector({ pool, redis: analyticsRedis, stream: ORDER_EVENTS_STREAM, group: 'analytics', consumer: `analytics-${process.pid}`, model: analyticsModel, onError: alert }),
];

// A read model that halts (for example on a gap) keeps the process up: /health turns 503 and an Operator can rebuild it
// with POST /admin/read-models/<name>/rebuild. Quietly serving stale reads is the thing to avoid, and the health check says so.
const app = buildApp({ serviceName: 'projector-service', pool, projectors });

const shutdown = async () => {
  await Promise.all(projectors.map((p) => p.stop()));
  await app.close();
  await pool.end();
  redis.disconnect();
  analyticsRedis.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
console.log(`projector-service listening on ${config.HOST}:${config.PORT}`);

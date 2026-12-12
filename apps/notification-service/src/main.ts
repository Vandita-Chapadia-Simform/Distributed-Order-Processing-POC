import { ORDER_EVENTS_STREAM } from '@dop/contracts';
import { loadConfig } from '@dop/config';
import { createPool, migrate } from '@dop/db';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { buildApp } from './app';
import { createEmailQueue, createMailer, startEmailWorker } from './email';
import { notificationMigrations } from './migrations';
import { startNotifier } from './notifier';

const config = loadConfig(
  z.object({
    PORT: z.coerce.number().int().positive().default(3005),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    SMTP_HOST: z.string().min(1).default('localhost'),
    SMTP_PORT: z.coerce.number().int().positive().default(1025),
    MAIL_FROM: z.string().min(1).default('orders@dop.example.test'),
    /** First retry delay of a failed send; each retry doubles it, with jitter. */
    EMAIL_BACKOFF_MS: z.coerce.number().int().positive().default(1000),
  }),
);

const pool = createPool(config.DATABASE_URL);
const streamRedis = new Redis(config.REDIS_URL);
// BullMQ blocks on its connection, so it needs one that never gives up on a request.
const bullConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });

const applied = await migrate(pool, notificationMigrations());
if (applied.length > 0) console.log(`notification-service applied migrations: ${applied.join(', ')}`);

const queue = createEmailQueue({ connection: bullConnection, backoffMs: config.EMAIL_BACKOFF_MS });
const worker = startEmailWorker({
  connection: bullConnection,
  pool,
  send: createMailer({ host: config.SMTP_HOST, port: config.SMTP_PORT, from: config.MAIL_FROM }),
  onError: (err) => console.error('email worker error:', err),
});
const notifier = await startNotifier({
  pool,
  queue,
  redis: streamRedis,
  stream: ORDER_EVENTS_STREAM,
  group: 'notifications',
  consumer: `notifications-${process.pid}`,
  onError: (err) => console.error('notifier error:', err),
});
// A halted consumer must not keep reporting healthy.
notifier.done.catch(() => process.exit(1));

const app = buildApp({ serviceName: 'notification-service' });

const shutdown = async () => {
  await notifier.stop();
  await worker.close();
  await queue.close();
  await app.close();
  await pool.end();
  streamRedis.disconnect();
  bullConnection.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
console.log(`notification-service listening on ${config.HOST}:${config.PORT}`);

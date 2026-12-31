import { randomUUID } from 'node:crypto';
import { createPool, migrate, type Migration, type Pool } from '@dop/db';
import pg from 'pg';
import { Redis } from 'ioredis';

/** Connection strings for the Compose infrastructure; override with env in CI or elsewhere. */
export const testUrls = {
  orders: process.env.TEST_ORDERS_DATABASE_URL ?? 'postgres://orders_svc:orders_svc@localhost:5433/orders',
  projections:
    process.env.TEST_PROJECTIONS_DATABASE_URL ?? 'postgres://projector_svc:projector_svc@localhost:5433/projections',
  inventory: process.env.TEST_INVENTORY_DATABASE_URL ?? 'postgres://inventory_svc:inventory_svc@localhost:5433/inventory',
  payments: process.env.TEST_PAYMENTS_DATABASE_URL ?? 'postgres://payments_svc:payments_svc@localhost:5433/payments',
  notifications:
    process.env.TEST_NOTIFICATIONS_DATABASE_URL ?? 'postgres://notifications_svc:notifications_svc@localhost:5433/notifications',
  redis: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379',
  rabbit: process.env.TEST_RABBIT_URL ?? 'amqp://guest:guest@localhost:5672',
};

/** Mailpit on the Compose infrastructure: SMTP to send, HTTP API to read what arrived. */
export const testMailpit = {
  smtpHost: process.env.TEST_MAILPIT_SMTP_HOST ?? 'localhost',
  smtpPort: Number(process.env.TEST_MAILPIT_SMTP_PORT ?? 1025),
  api: process.env.TEST_MAILPIT_API_URL ?? 'http://localhost:8025',
};

/** A name prefix unique to one test file, so exchanges and queues never collide. */
export function testPrefix(): string {
  return `t${randomUUID().slice(0, 8)}.`;
}

export interface TestDb {
  pool: Pool;
  schema: string;
  /** Drop the schema and close the pool. */
  drop(): Promise<void>;
}

/** A private schema in a service database, migrated and thrown away per test file. */
export async function createTestDb(url: string, migrations: Migration[]): Promise<TestDb> {
  const schema = `test_${randomUUID().replace(/-/g, '')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const pool = createPool(url, { schema });
  await migrate(pool, migrations);
  return {
    pool,
    schema,
    async drop() {
      await pool.end();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      await c.query(`DROP SCHEMA ${schema} CASCADE`);
      await c.end();
    },
  };
}

export interface TestRedis {
  redis: Redis;
  /** A new connection, for a blocking consumer. */
  connect(): Redis;
  /** A stream name unique to this test file. */
  stream: string;
  drop(): Promise<void>;
}

export function createTestRedis(): TestRedis {
  const stream = `test.orders.events.${randomUUID()}`;
  const extra: Redis[] = [];
  const redis = new Redis(testUrls.redis);
  return {
    redis,
    stream,
    connect() {
      const r = new Redis(testUrls.redis);
      extra.push(r);
      return r;
    },
    async drop() {
      // Everything named after this test's Stream: its groups' Dead letters, and further Streams tests derived from it.
      const keys = await redis.keys(`${stream}*`);
      if (keys.length > 0) await redis.del(...keys);
      await Promise.all([redis.quit(), ...extra.map((r) => r.quit())]);
    },
  };
}

export async function waitFor<T>(probe: () => Promise<T | undefined | false>, timeoutMs = 5000, stepMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/**
 * Wait for the message with this `messageId` to reach a dead-letter queue, and take it off. Takes anything that can
 * `get` from a queue (an amqplib channel), so this package needs no broker client of its own.
 */
export async function waitForDeadLetter<M extends { content: Buffer }>(
  channel: { get(queue: string, options: { noAck: boolean }): Promise<M | false> },
  queue: string,
  messageId: string,
  timeoutMs = 5000,
): Promise<M> {
  return waitFor(async () => {
    for (;;) {
      const m = await channel.get(queue, { noAck: true });
      if (!m) return undefined;
      if (JSON.parse(m.content.toString()).messageId === messageId) return m;
    }
  }, timeoutMs, 20);
}

export * from './http';
export * from './nest';

export { outage } from './outage';

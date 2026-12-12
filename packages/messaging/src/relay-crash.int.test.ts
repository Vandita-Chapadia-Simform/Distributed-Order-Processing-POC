import { randomUUID } from 'node:crypto';
import type { Pool } from '@dop/db';
import { createRelay, enqueue, outboxMigration } from '@dop/outbox';
import { createTestDb, testPrefix, testUrls, waitFor, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectRabbit,
  consumeQueue,
  declareTopology,
  deleteTopology,
  inboxMigration,
  processOnce,
  rabbitPublisher,
  systemTopology,
  type Rabbit,
  type RunningConsumer,
} from './index';

let db: TestDb;
let rabbit: Rabbit;
let consumer: RunningConsumer;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [20, 40, 60] });

/** Every delivery the consumer got, and every time its work really ran. */
const deliveries: string[] = [];
const effects: string[] = [];

beforeAll(async () => {
  db = await createTestDb(testUrls.inventory, [outboxMigration, inboxMigration]);
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  consumer = await consumeQueue({
    channel: rabbit.channel,
    queue: topo.queues.inventoryCommands,
    service: 'inventory-service',
    retryDelaysMs: topo.spec.retryDelaysMs,
    handler: async (raw) => {
      const { messageId } = raw as { messageId: string };
      deliveries.push(messageId);
      await processOnce(db.pool, 'inventory-service', messageId, async () => {
        effects.push(messageId);
      });
    },
  });
});
afterAll(async () => {
  await consumer.stop();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await db.drop();
});

/**
 * A pool whose first mark of a row as published fails, as if the relay process died right after the broker
 * confirmed the publish: the row stays unpublished although the message is on its way.
 */
function crashingAfterPublish(pool: Pool): { pool: Pool; crashes: () => number } {
  let crashes = 0;
  const wrapped = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop !== 'connect') return Reflect.get(target, prop, receiver);
      return async () => {
        const client = await target.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        client.query = ((text: unknown, ...rest: unknown[]) => {
          if (typeof text === 'string' && text.startsWith('UPDATE outbox SET published_at') && crashes === 0) {
            crashes++;
            return Promise.reject(new Error('relay crashed after publishing, before marking'));
          }
          return query(text, ...rest);
        }) as typeof client.query;
        return client;
      };
    },
  });
  return { pool: wrapped, crashes: () => crashes };
}

describe('an outbox relay that crashes between publishing and marking', () => {
  it('publishes the row again when it comes back, and the consumer absorbs the duplicate', async () => {
    const messageId = randomUUID();
    await enqueue(db.pool, [{ destination: 'rabbit', routingKey: 'inventory.reserve', message: { messageId, type: 'ReserveStock' } }]);

    const crashing = crashingAfterPublish(db.pool);
    const publishers = { rabbit: rabbitPublisher(rabbit.channel, topo.exchanges.commands) };
    const crashed = createRelay({ pool: crashing.pool, publishers });
    await expect(crashed.drain()).rejects.toThrow('relay crashed');
    expect(crashing.crashes()).toBe(1);
    const unmarked = await db.pool.query('SELECT published_at FROM outbox');
    expect(unmarked.rows[0].published_at).toBeNull(); // still pending, so the next relay will publish it again

    const restarted = createRelay({ pool: db.pool, publishers });
    expect(await restarted.drain()).toBe(1);
    expect((await db.pool.query('SELECT published_at FROM outbox')).rows[0].published_at).not.toBeNull();

    await waitFor(async () => deliveries.filter((id) => id === messageId).length === 2);
    expect(deliveries.filter((id) => id === messageId)).toHaveLength(2); // the same message, delivered twice
    expect(effects.filter((id) => id === messageId)).toHaveLength(1); // and acted on once
    expect((await db.pool.query('SELECT count(*)::int AS n FROM inbox WHERE message_id = $1', [messageId])).rows[0].n).toBe(1);
  });
});

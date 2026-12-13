import { randomUUID } from 'node:crypto';
import { commitStockSchema, reserveStockSchema, routingKeys, stockReservedReplySchema } from '@dop/contracts';
import { connectRabbit, declareTopology, deleteTopology, publishMessage, systemTopology, type Rabbit } from '@dop/messaging';
import { createTestDb, testPrefix, testUrls, waitFor, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startInventory, type RunningInventory } from './inventory';
import { inventoryMigrations } from './migrations';

const COMMIT_DELAY_MS = 600;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [100, 150, 200] });
let db: TestDb;
let rabbit: Rabbit;
let inventory: RunningInventory;
const replies: { key: string; orderId: string; at: number; body: unknown }[] = [];

beforeAll(async () => {
  db = await createTestDb(testUrls.inventory, inventoryMigrations());
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  await rabbit.channel.consume(
    topo.queues.orderReplies,
    (m) => {
      if (!m) return;
      const body = JSON.parse(m.content.toString());
      replies.push({ key: m.fields.routingKey, orderId: body.orderId, at: Date.now(), body });
    },
    { noAck: true },
  );
  inventory = await startInventory({ pool: db.pool, rabbit: await connectRabbit(testUrls.rabbit), topology: topo, relayPollMs: 20, commitDelayMs: COMMIT_DELAY_MS });
});
afterAll(async () => {
  await inventory.stop();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await db.drop();
});

const base = (type: string, orderId: string, payload: unknown) => ({
  messageId: randomUUID(),
  schemaVersion: 1,
  type,
  orderId,
  correlationId: orderId,
  causationId: randomUUID(),
  occurredAt: new Date().toISOString(),
  actor: { kind: 'system', id: 'order-service' },
  payload,
});
const reply = (orderId: string, key: string) => waitFor(async () => replies.find((r) => r.orderId === orderId && r.key === key), 8000, 20);

describe('the commit delay of the demo', () => {
  it('holds a CommitStock for the configured time, so an order stays Paid, and delays nothing else', async () => {
    const orderId = randomUUID();
    const sku = `T-${randomUUID()}`;
    await db.pool.query('INSERT INTO stock (sku, on_hand, reserved) VALUES ($1, 5, 0)', [sku]);

    const reserve = reserveStockSchema.parse(base('ReserveStock', orderId, { lines: [{ sku, qty: 1 }] }));
    const reserveSentAt = Date.now();
    await publishMessage(rabbit.channel, topo.exchanges.commands, routingKeys.reserveStock, reserve);
    const reserved = await reply(orderId, routingKeys.stockReserved);
    expect(reserved.at - reserveSentAt).toBeLessThan(COMMIT_DELAY_MS); // a reserve is not held

    const { reservationId } = stockReservedReplySchema.parse(reserved.body).payload;
    const commit = commitStockSchema.parse(base('CommitStock', orderId, { reservationId }));
    const commitSentAt = Date.now();
    await publishMessage(rabbit.channel, topo.exchanges.commands, routingKeys.commitStock, commit);
    const committed = await reply(orderId, routingKeys.stockCommitted);
    expect(committed.at - commitSentAt).toBeGreaterThanOrEqual(COMMIT_DELAY_MS - 50); // a commit is
    expect((await db.pool.query('SELECT on_hand FROM stock WHERE sku = $1', [sku])).rows[0].on_hand).toBe(4);
  });
});

import { randomUUID } from 'node:crypto';
import {
  outOfStockReplySchema,
  reserveStockSchema,
  routingKeys,
  stockReservedReplySchema,
  type ReserveStock,
} from '@dop/contracts';
import { connectRabbit, declareTopology, deleteTopology, publishMessage, systemTopology, deadLetterQueueName, type Rabbit } from '@dop/messaging';
import { createTestDb, testPrefix, testUrls, waitFor, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inventoryMigrations } from './migrations';
import { startInventory, type RunningInventory } from './inventory';

let db: TestDb;
let rabbit: Rabbit;
let inventory: RunningInventory;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });

beforeAll(async () => {
  db = await createTestDb(testUrls.inventory, inventoryMigrations());
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  inventory = await startInventory({ pool: db.pool, rabbit: await connectRabbit(testUrls.rabbit), topology: topo, relayPollMs: 20 });
});
afterAll(async () => {
  await inventory.stop();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await db.drop();
});

function command(lines: ReserveStock['payload']['lines'], over: Partial<ReserveStock> = {}): ReserveStock {
  const orderId = randomUUID();
  return reserveStockSchema.parse({
    messageId: randomUUID(),
    schemaVersion: 1,
    type: 'ReserveStock',
    orderId,
    correlationId: orderId,
    causationId: randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: { kind: 'system', id: 'order-service' },
    payload: { lines },
    ...over,
  });
}

const send = (c: ReserveStock) => publishMessage(rabbit.channel, topo.exchanges.commands, routingKeys.reserveStock, c);

/** The next reply for an order, from the order.replies queue. */
interface Reply {
  key: string;
  body: { orderId: string; payload: { missingLines: { available: number }[] } };
}

async function replyFor(orderId: string): Promise<Reply> {
  const seen: Reply[] = [];
  return waitFor(async () => {
    for (;;) {
      const m = await rabbit.channel.get(topo.queues.orderReplies, { noAck: true });
      if (!m) break;
      seen.push({ key: m.fields.routingKey, body: JSON.parse(m.content.toString()) });
    }
    return seen.find((r) => r.body.orderId === orderId);
  });
}

const stockOf = async (sku: string) => (await db.pool.query('SELECT on_hand, reserved FROM stock WHERE sku = $1', [sku])).rows[0];

describe('reserving stock', () => {
  it('reserves every line and replies StockReserved', async () => {
    const before = await stockOf('SKU-WIDGET');
    const c = command([{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }]);
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(routingKeys.stockReserved);
    const parsed = stockReservedReplySchema.parse(reply.body);
    expect(parsed).toMatchObject({
      orderId: c.orderId,
      correlationId: c.correlationId,
      causationId: c.messageId,
      actor: { kind: 'system', id: 'inventory-service' },
    });
    expect((await stockOf('SKU-WIDGET')).reserved).toBe(before.reserved + 2);
    const row = (await db.pool.query('SELECT reservation_id, status FROM reservations WHERE order_id = $1', [c.orderId])).rows[0];
    expect(row).toMatchObject({ reservation_id: parsed.payload.reservationId, status: 'reserved' });
  });

  it('replies OutOfStock listing the missing line for the zero-stock SKU and reserves nothing', async () => {
    const c = command([{ sku: 'SKU-SOLDOUT', qty: 1 }]);
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(routingKeys.outOfStock);
    expect(outOfStockReplySchema.parse(reply.body).payload.missingLines).toEqual([{ sku: 'SKU-SOLDOUT', requested: 1, available: 0 }]);
    expect(await stockOf('SKU-SOLDOUT')).toEqual({ on_hand: 0, reserved: 0 });
    expect((await db.pool.query('SELECT 1 FROM reservations WHERE order_id = $1', [c.orderId])).rowCount).toBe(0);
  });

  it('is all-or-nothing: one short line means no line is reserved', async () => {
    const before = await stockOf('SKU-GADGET');
    const c = command([{ sku: 'SKU-GADGET', qty: 5 }, { sku: 'SKU-SOLDOUT', qty: 2 }]);
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(routingKeys.outOfStock);
    expect(outOfStockReplySchema.parse(reply.body).payload.missingLines).toEqual([{ sku: 'SKU-SOLDOUT', requested: 2, available: 0 }]);
    expect(await stockOf('SKU-GADGET')).toEqual(before);
  });

  it('adds up repeated lines of the same SKU instead of reserving each against the full stock', async () => {
    const before = await stockOf('SKU-WIDGET');
    const small = command([{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-WIDGET', qty: 3 }]);
    await send(small);
    expect((await replyFor(small.orderId)).key).toBe(routingKeys.stockReserved);
    expect((await stockOf('SKU-WIDGET')).reserved).toBe(before.reserved + 5);

    const tooMany = command([{ sku: 'SKU-WIDGET', qty: 60 }, { sku: 'SKU-WIDGET', qty: 60 }]);
    await send(tooMany);
    const reply = await replyFor(tooMany.orderId);
    expect(reply.key).toBe(routingKeys.outOfStock); // not a constraint failure ending in the DLQ
    expect(outOfStockReplySchema.parse(reply.body).payload.missingLines).toEqual([
      { sku: 'SKU-WIDGET', requested: 120, available: before.on_hand - before.reserved - 5 },
    ]);
  });

  it('treats a SKU unknown to inventory as having nothing available', async () => {
    const c = command([{ sku: 'SKU-UNHEARD-OF', qty: 1 }]);
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(outOfStockReplySchema.parse(reply.body).payload.missingLines).toEqual([{ sku: 'SKU-UNHEARD-OF', requested: 1, available: 0 }]);
  });

  it('lets the low-stock SKU be reserved until it is exhausted', async () => {
    const outcome = async (qty: number) => {
      const c = command([{ sku: 'SKU-RARE', qty }]);
      await send(c);
      const r = await replyFor(c.orderId);
      return r.key === routingKeys.stockReserved ? 'reserved' : `short:${r.body.payload.missingLines[0]?.available}`;
    };
    expect(await outcome(2)).toBe('reserved'); // 3 -> 1 left
    expect(await outcome(2)).toBe('short:1');
    expect(await outcome(1)).toBe('reserved'); // 0 left
    expect(await outcome(1)).toBe('short:0');
    expect(await stockOf('SKU-RARE')).toEqual({ on_hand: 3, reserved: 3 });
  });
});

describe('duplicates', () => {
  it('has no second effect when the same command is delivered twice', async () => {
    const before = await stockOf('SKU-WIDGET');
    const c = command([{ sku: 'SKU-WIDGET', qty: 3 }]);
    await send(c);
    await send(c);
    await replyFor(c.orderId);
    await waitFor(async () => (await rabbit.channel.checkQueue(topo.queues.inventoryCommands)).messageCount === 0);
    await new Promise((r) => setTimeout(r, 200));
    expect((await stockOf('SKU-WIDGET')).reserved).toBe(before.reserved + 3);
    expect((await rabbit.channel.checkQueue(topo.queues.orderReplies)).messageCount).toBe(0); // no second reply
    expect(Number((await db.pool.query('SELECT count(*) FROM reservations WHERE order_id = $1', [c.orderId])).rows[0].count)).toBe(1);
  });

  it('answers a resent command for an order that already holds a reservation with the same reservation', async () => {
    const before = await stockOf('SKU-WIDGET');
    const first = command([{ sku: 'SKU-WIDGET', qty: 1 }]);
    await send(first);
    const r1 = stockReservedReplySchema.parse((await replyFor(first.orderId)).body);
    const resend = command([{ sku: 'SKU-WIDGET', qty: 1 }], { orderId: first.orderId, correlationId: first.orderId });
    await send(resend);
    const r2 = stockReservedReplySchema.parse((await replyFor(first.orderId)).body);
    expect(r2.payload.reservationId).toBe(r1.payload.reservationId);
    expect((await stockOf('SKU-WIDGET')).reserved).toBe(before.reserved + 1);
  });
});

describe('failures', () => {
  it('retries a transient failure and completes once the fault clears, reserving once', async () => {
    const before = await stockOf('SKU-GADGET');
    await db.pool.query('ALTER TABLE stock RENAME TO stock_offline');
    const c = command([{ sku: 'SKU-GADGET', qty: 1 }]);
    await send(c);
    await new Promise((r) => setTimeout(r, 80)); // at least one failed attempt, now waiting in a retry tier
    await db.pool.query('ALTER TABLE stock_offline RENAME TO stock');
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(routingKeys.stockReserved);
    expect((await stockOf('SKU-GADGET')).reserved).toBe(before.reserved + 1);
  });

  it('dead-letters a command that keeps failing, naming the service', async () => {
    await db.pool.query('ALTER TABLE stock RENAME TO stock_offline');
    const c = command([{ sku: 'SKU-GADGET', qty: 1 }]);
    await send(c);
    const dlq = deadLetterQueueName(topo.queues.inventoryCommands);
    await waitFor(async () => (await rabbit.channel.checkQueue(dlq)).messageCount === 1, 5000, 20);
    await db.pool.query('ALTER TABLE stock_offline RENAME TO stock');
    const dead = await rabbit.channel.get(dlq, { noAck: true });
    if (!dead) throw new Error('expected a dead letter');
    expect(JSON.parse(dead.content.toString()).messageId).toBe(c.messageId);
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'inventory-service', 'x-attempt': 4 });
    expect((await db.pool.query('SELECT 1 FROM inbox WHERE message_id = $1', [c.messageId])).rowCount).toBe(0);
  });
});

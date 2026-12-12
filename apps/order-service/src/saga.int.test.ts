import { randomUUID } from 'node:crypto';
import {
  orderRejectedEventSchema,
  reserveStockSchema,
  routingKeys,
  stockReservedEventSchema,
  type MessageEnvelope,
} from '@dop/contracts';
import {
  connectRabbit,
  deadLetterQueueName,
  declareTopology,
  deleteTopology,
  publishMessage,
  systemTopology,
  type Rabbit,
} from '@dop/messaging';
import { publishEvent } from '@dop/streams';
import { createTestDb, createTestRedis, testPrefix, testUrls, waitFor, type TestDb, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedCatalogue } from './domain/catalogue';
import { readStream } from './eventstore';
import { orderMigrations } from './migrations';
import { createPlaceOrder } from './place-order';
import { startOrderRuntime, type RunningOrderRuntime } from './runtime';

let db: TestDb;
let rd: TestRedis;
let rabbit: Rabbit;
let runtime: RunningOrderRuntime;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });
const placeOrder = () => createPlaceOrder({ pool: db.pool, catalogue: seedCatalogue });

beforeAll(async () => {
  db = await createTestDb(testUrls.orders, orderMigrations());
  rd = createTestRedis();
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  await rabbit.channel.consume(
    topo.queues.inventoryCommands,
    (m) => {
      if (m) commands.push({ body: reserveStockSchema.parse(JSON.parse(m.content.toString())), key: m.fields.routingKey });
    },
    { noAck: true },
  );
  runtime = await startOrderRuntime({
    pool: db.pool,
    rabbit: await connectRabbit(testUrls.rabbit),
    topology: topo,
    streamPublisher: async (row) => void (await publishEvent(rd.redis, rd.stream, row.message as Parameters<typeof publishEvent>[2])),
    relayPollMs: 20,
  });
});
afterAll(async () => {
  await runtime.stop();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await rd.drop();
  await db.drop();
});

let n = 0;
async function place(lines = [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }]) {
  const { orderId } = await placeOrder()({ idempotencyKey: `saga-${++n}-${randomUUID()}`, lines, simulate: 'success' });
  return orderId;
}

/** Every command that reached inventory.commands (nothing consumes them here), in arrival order. */
const commands: { body: ReturnType<typeof reserveStockSchema.parse>; key: string }[] = [];

/** The commands sent for an order, once at least one has arrived. */
async function commandsFor(orderId: string) {
  const found = await waitFor(async () => {
    const mine = commands.filter((c) => c.body.orderId === orderId);
    return mine.length > 0 ? mine : undefined;
  });
  return { commands: found.map((c) => c.body), keys: found.map((c) => c.key) };
}

/**
 * Wait until everything done so far has been handled and published, so "nothing else happened"
 * is proven by order rather than by waiting. A fresh order's reply is queued behind every reply
 * sent before it (replies are handled one at a time), and a second fresh order's command is
 * queued behind every outbox row written before it (the relay publishes in order).
 */
async function settled(): Promise<void> {
  const first = await place();
  await sendReply(reserved(first));
  await waitFor(async () => (await history(first)).includes('StockReserved'));
  await commandsFor(await place());
}

const reply = (type: string, orderId: string, payload: unknown, messageId: string = randomUUID()): MessageEnvelope => ({
  messageId,
  schemaVersion: 1,
  type,
  orderId,
  correlationId: orderId,
  causationId: randomUUID(),
  occurredAt: new Date().toISOString(),
  actor: { kind: 'system', id: 'inventory-service' },
  payload,
});
const replyKeys: Record<string, string> = { StockReserved: routingKeys.stockReserved, OutOfStock: routingKeys.outOfStock };
const sendReply = (m: MessageEnvelope) => publishMessage(rabbit.channel, topo.exchanges.replies, replyKeys[m.type]!, m);
const reserved = (orderId: string, messageId?: string) =>
  reply('StockReserved', orderId, { reservationId: randomUUID() }, messageId);
const outOfStock = (orderId: string, messageId?: string) =>
  reply('OutOfStock', orderId, { missingLines: [{ sku: 'SKU-WIDGET', requested: 2, available: 0 }] }, messageId);
const history = async (orderId: string) => (await readStream(db.pool, orderId)).map((e) => e.type);

describe('placing an order sends the reserve command', () => {
  it('publishes exactly one ReserveStock for the order, caused by OrderPlaced, with its lines', async () => {
    const orderId = await place();
    await settled();
    const { commands: sent, keys } = await commandsFor(orderId);
    expect(sent).toHaveLength(1);
    expect(keys).toEqual([routingKeys.reserveStock]);
    const [placed] = await readStream(db.pool, orderId);
    expect(sent[0]).toMatchObject({
      type: 'ReserveStock',
      orderId,
      correlationId: orderId,
      causationId: placed!.eventId,
      actor: { kind: 'system', id: 'order-service' },
      payload: { lines: [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }] },
    });
  });

  it('writes the command in the same transaction as the event: both rows exist, command after the event', async () => {
    const orderId = await place();
    const rows = (await db.pool.query("SELECT destination, routing_key FROM outbox WHERE message->>'streamId' = $1 OR message->>'orderId' = $1 ORDER BY id", [orderId])).rows;
    expect(rows.map((r) => `${r.destination}:${r.routing_key}`)).toEqual(['stream:orders.events', 'rabbit:inventory.reserve']);
  });
});

describe('stock reserved reply', () => {
  it('records StockReserved caused by the reply, sends no further command, and reaches the stream', async () => {
    const orderId = await place();
    await commandsFor(orderId);
    const r = reserved(orderId);
    await sendReply(r);
    await waitFor(async () => (await history(orderId)).includes('StockReserved'));
    await settled();

    const events = await readStream(db.pool, orderId);
    expect(events.map((e) => [e.version, e.type])).toEqual([[1, 'OrderPlaced'], [2, 'StockReserved']]);
    const parsed = stockReservedEventSchema.parse(events[1]);
    expect(parsed.causationId).toBe(r.messageId);
    expect(parsed.actor).toEqual({ kind: 'system', id: 'inventory-service' });
    expect(parsed.payload.reservationId).toBe((r.payload as { reservationId: string }).reservationId);
    expect(commands.filter((c) => c.body.orderId === orderId)).toHaveLength(1); // the reply sent no further command

    const inStream = await waitFor(async () => {
      const entries = await rd.redis.xrange(rd.stream, '-', '+');
      return entries.filter(([, f]) => f[f.indexOf('streamId') + 1] === orderId && f[f.indexOf('type') + 1] === 'StockReserved').length === 1;
    });
    expect(inStream).toBe(true);
  });
});

describe('out of stock reply', () => {
  it('records OrderRejected with the missing lines', async () => {
    const orderId = await place([{ sku: 'SKU-SOLDOUT', qty: 1 }]);
    await commandsFor(orderId);
    await sendReply(outOfStock(orderId));
    await waitFor(async () => (await history(orderId)).includes('OrderRejected'));
    const rejected = orderRejectedEventSchema.parse((await readStream(db.pool, orderId))[1]);
    expect(rejected.payload).toEqual({
      reason: 'out_of_stock',
      missingLines: [{ sku: 'SKU-WIDGET', requested: 2, available: 0 }],
    });
  });
});

describe('duplicate and late replies', () => {
  it('has no second effect when the same reply is delivered twice', async () => {
    const orderId = await place();
    await commandsFor(orderId);
    const r = reserved(orderId);
    await sendReply(r);
    await sendReply(r);
    await waitFor(async () => (await history(orderId)).includes('StockReserved'));
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved']);
    expect(Number((await db.pool.query('SELECT count(*) FROM inbox WHERE message_id = $1', [r.messageId])).rows[0].count)).toBe(1);
  });

  it('ignores a different reply that arrives after the order already moved on', async () => {
    const orderId = await place();
    await commandsFor(orderId);
    await sendReply(reserved(orderId));
    await waitFor(async () => (await history(orderId)).includes('StockReserved'));
    await sendReply(outOfStock(orderId));
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved']);
    expect((await rabbit.channel.checkQueue(deadLetterQueueName(topo.queues.orderReplies))).messageCount).toBe(0);
  });
});

describe('failures', () => {
  it('dead-letters a reply for an order that does not exist, after the retry tiers', async () => {
    const r = reserved(randomUUID());
    await sendReply(r);
    const dlq = deadLetterQueueName(topo.queues.orderReplies);
    await waitFor(async () => (await rabbit.channel.checkQueue(dlq)).messageCount === 1, 5000, 20);
    const dead = await rabbit.channel.get(dlq, { noAck: true });
    if (!dead) throw new Error('expected a dead letter');
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'order-service', 'x-attempt': 4 });
  });
});

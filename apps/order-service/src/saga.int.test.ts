import { randomUUID } from 'node:crypto';
import {
  messageEnvelopeSchema,
  orderConfirmedEventSchema,
  orderExpiredEventSchema,
  paymentDeadlineJobId,
  paymentTimedOutEventSchema,
  latePaymentIgnoredEventSchema,
  orderRejectedEventSchema,
  paymentRoutingKeys,
  paymentFailedEventSchema,
  paymentSucceededEventSchema,
  routingKeys,
  stockCommittedEventSchema,
  stockReleasedEventSchema,
  stockReservedEventSchema,
  type MessageEnvelope,
  type SimulationMode,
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
import { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDeadlineHandler, createDeadlineQueue } from './deadline';
import { seedCatalogue } from './domain/catalogue';
import { readStream } from './eventstore';
import { orderMigrations } from './migrations';
import { createPlaceOrder } from './place-order';
import { startOrderRuntime, type RunningOrderRuntime } from './runtime';

let db: TestDb;
let rd: TestRedis;
let rabbit: Rabbit;
let runtime: RunningOrderRuntime;
let bullConnection: Redis;
let deadlineQueue: Queue;
const bullPrefix = `bull.${randomUUID().slice(0, 8)}`;
/** Far longer than any test, so a deadline only fires when a test fires it by hand. */
const PAYMENT_DEADLINE_MS = 3_600_000;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });
const placeOrder = () => createPlaceOrder({ pool: db.pool, catalogue: seedCatalogue });

beforeAll(async () => {
  db = await createTestDb(testUrls.orders, orderMigrations());
  rd = createTestRedis();
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  for (const queue of [topo.queues.inventoryCommands, topo.queues.paymentCommands]) {
    await rabbit.channel.consume(
      queue,
      (m) => {
        if (m) commands.push({ ...messageEnvelopeSchema.parse(JSON.parse(m.content.toString())), key: m.fields.routingKey });
      },
      { noAck: true },
    );
  }
  bullConnection = new Redis(testUrls.redis, { maxRetriesPerRequest: null });
  deadlineQueue = createDeadlineQueue({ connection: bullConnection, prefix: bullPrefix });
  runtime = await startOrderRuntime({
    pool: db.pool,
    rabbit: await connectRabbit(testUrls.rabbit),
    topology: topo,
    streamPublisher: async (row) => void (await publishEvent(rd.redis, rd.stream, row.message as Parameters<typeof publishEvent>[2])),
    bullConnection,
    bullPrefix,
    paymentDeadlineMs: PAYMENT_DEADLINE_MS,
    relayPollMs: 20,
  });
});
afterAll(async () => {
  await runtime.stop();
  await deadlineQueue.obliterate({ force: true });
  await deadlineQueue.close();
  bullConnection.disconnect();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await rd.drop();
  await db.drop();
});

let n = 0;
async function place(lines = [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }], simulate: SimulationMode = 'success') {
  const { orderId } = await placeOrder()({ idempotencyKey: `saga-${++n}-${randomUUID()}`, lines, simulate });
  return orderId;
}

/** Every command that reached a service's command queue (nothing consumes them here), in arrival order. */
const commands: (MessageEnvelope & { key: string })[] = [];
const sentFor = (orderId: string) => commands.filter((c) => c.orderId === orderId);

/** The commands sent for an order, once at least `count` have arrived. */
async function commandsFor(orderId: string, count = 1) {
  return waitFor(async () => (sentFor(orderId).length >= count ? sentFor(orderId) : undefined));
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

type Sender = 'inventory-service' | 'payment-service';
const reply = (type: string, orderId: string, payload: unknown, sender: Sender, messageId: string = randomUUID()): MessageEnvelope => ({
  messageId,
  schemaVersion: 1,
  type,
  orderId,
  correlationId: orderId,
  causationId: randomUUID(),
  occurredAt: new Date().toISOString(),
  actor: { kind: 'system', id: sender },
  payload,
});
const replyKeys: Record<string, string> = {
  StockReserved: routingKeys.stockReserved,
  OutOfStock: routingKeys.outOfStock,
  StockCommitted: routingKeys.stockCommitted,
  StockReleased: routingKeys.stockReleased,
  PaymentSucceeded: paymentRoutingKeys.paymentSucceeded,
  PaymentDeclined: paymentRoutingKeys.paymentDeclined,
  PaymentRefunded: paymentRoutingKeys.paymentRefunded,
};
const sendReply = (m: MessageEnvelope) => publishMessage(rabbit.channel, topo.exchanges.replies, replyKeys[m.type]!, m);

const RESERVATION = '22222222-2222-4222-8222-222222222222';
const PAYMENT = '33333333-3333-4333-8333-333333333333';
const reserved = (orderId: string, messageId?: string) =>
  reply('StockReserved', orderId, { reservationId: RESERVATION }, 'inventory-service', messageId);
const outOfStock = (orderId: string, messageId?: string) =>
  reply('OutOfStock', orderId, { missingLines: [{ sku: 'SKU-WIDGET', requested: 2, available: 0 }] }, 'inventory-service', messageId);
const paid = (orderId: string, amount = 1, messageId?: string) =>
  reply('PaymentSucceeded', orderId, { paymentId: PAYMENT, amount }, 'payment-service', messageId);
const declined = (orderId: string, messageId?: string) =>
  reply('PaymentDeclined', orderId, { reason: 'card_declined' }, 'payment-service', messageId);
const released = (orderId: string, messageId?: string) =>
  reply('StockReleased', orderId, { reservationId: RESERVATION }, 'inventory-service', messageId);
const committed = (orderId: string, messageId?: string) =>
  reply('StockCommitted', orderId, { reservationId: RESERVATION }, 'inventory-service', messageId);

const refunded = (orderId: string, messageId?: string) =>
  reply('PaymentRefunded', orderId, { paymentId: PAYMENT }, 'payment-service', messageId);

const DEADLINE_AT = '2026-12-13T10:00:30.000Z';
/** What the deadline worker does when the deadline job of an order fires. */
const fireDeadline = (orderId: string) =>
  createDeadlineHandler({ pool: db.pool, catalogue: seedCatalogue })({ orderId }, { deadlineAt: DEADLINE_AT, jobId: paymentDeadlineJobId(orderId) });
const history = async (orderId: string) => (await readStream(db.pool, orderId)).map((e) => e.type);
const reaches = (orderId: string, type: string) => waitFor(async () => (await history(orderId)).includes(type));

/** Drive a new order through replies up to a step. */
async function orderAt(step: 'reserved' | 'paid' | 'confirmed', simulate: SimulationMode = 'success') {
  const orderId = await place(undefined, simulate);
  await commandsFor(orderId);
  await sendReply(reserved(orderId));
  await reaches(orderId, 'StockReserved');
  if (step === 'reserved') return orderId;
  await sendReply(paid(orderId));
  await reaches(orderId, 'PaymentSucceeded');
  if (step === 'paid') return orderId;
  await sendReply(committed(orderId));
  await reaches(orderId, 'OrderConfirmed');
  return orderId;
}

const typesSent = (orderId: string) => sentFor(orderId).map((c) => c.type);

describe('placing an order sends the reserve command', () => {
  it('publishes exactly one ReserveStock for the order, caused by OrderPlaced, with its lines', async () => {
    const orderId = await place();
    await settled();
    const sent = sentFor(orderId);
    expect(sent).toHaveLength(1);
    const [placed] = await readStream(db.pool, orderId);
    expect(sent[0]).toMatchObject({
      type: 'ReserveStock',
      key: routingKeys.reserveStock,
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
  it('records StockReserved caused by the reply, charges the total in the requested mode, and reaches the stream', async () => {
    const orderId = await place(undefined, 'flaky');
    await commandsFor(orderId);
    const r = reserved(orderId);
    await sendReply(r);
    await reaches(orderId, 'StockReserved');
    const [, charge] = await commandsFor(orderId, 2);

    const events = await readStream(db.pool, orderId);
    expect(events.map((e) => [e.version, e.type])).toEqual([[1, 'OrderPlaced'], [2, 'StockReserved']]);
    const parsed = stockReservedEventSchema.parse(events[1]);
    expect(parsed.causationId).toBe(r.messageId);
    expect(parsed.actor).toEqual({ kind: 'system', id: 'inventory-service' });
    expect(parsed.payload.reservationId).toBe(RESERVATION);

    const total = 2 * seedCatalogue['SKU-WIDGET']! + seedCatalogue['SKU-GADGET']!;
    expect(charge).toMatchObject({
      type: 'ChargePayment',
      key: paymentRoutingKeys.chargePayment,
      causationId: r.messageId,
      actor: { kind: 'system', id: 'order-service' },
      payload: { amount: total, simulate: 'flaky' },
    });

    const inStream = await waitFor(async () => {
      const entries = await rd.redis.xrange(rd.stream, '-', '+');
      return entries.filter(([, f]) => f[f.indexOf('streamId') + 1] === orderId && f[f.indexOf('type') + 1] === 'StockReserved').length === 1;
    });
    expect(inStream).toBe(true);
  });
});

describe('out of stock reply', () => {
  it('records OrderRejected with the missing lines and charges nothing', async () => {
    const orderId = await place([{ sku: 'SKU-SOLDOUT', qty: 1 }]);
    await commandsFor(orderId);
    await sendReply(outOfStock(orderId));
    await reaches(orderId, 'OrderRejected');
    await settled();
    const rejected = orderRejectedEventSchema.parse((await readStream(db.pool, orderId))[1]);
    expect(rejected.payload).toEqual({
      reason: 'out_of_stock',
      missingLines: [{ sku: 'SKU-WIDGET', requested: 2, available: 0 }],
    });
    expect(typesSent(orderId)).toEqual(['ReserveStock']);
  });
});

describe('payment succeeded reply', () => {
  it('records PaymentSucceeded with the payment and amount, and commits the reservation', async () => {
    const orderId = await orderAt('reserved');
    const r = paid(orderId, 4_999);
    await sendReply(r);
    await reaches(orderId, 'PaymentSucceeded');
    const [, , commit] = await commandsFor(orderId, 3);

    const event = paymentSucceededEventSchema.parse((await readStream(db.pool, orderId))[2]);
    expect(event).toMatchObject({ version: 3, causationId: r.messageId, actor: { kind: 'system', id: 'payment-service' } });
    expect(event.payload).toEqual({ paymentId: PAYMENT, amount: 4_999 });
    expect(commit).toMatchObject({
      type: 'CommitStock',
      key: routingKeys.commitStock,
      causationId: r.messageId,
      payload: { reservationId: RESERVATION },
    });
  });
});

describe('stock committed reply', () => {
  it('records StockCommitted and OrderConfirmed with the total, and sends nothing more', async () => {
    const orderId = await orderAt('confirmed');
    await settled();
    const events = await readStream(db.pool, orderId);
    expect(events.map((e) => [e.version, e.type])).toEqual([
      [1, 'OrderPlaced'],
      [2, 'StockReserved'],
      [3, 'PaymentSucceeded'],
      [4, 'StockCommitted'],
      [5, 'OrderConfirmed'],
    ]);
    expect(stockCommittedEventSchema.parse(events[3]).payload).toEqual({ reservationId: RESERVATION });
    const total = 2 * seedCatalogue['SKU-WIDGET']! + seedCatalogue['SKU-GADGET']!;
    expect(orderConfirmedEventSchema.parse(events[4]).payload).toEqual({ total });
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'CommitStock']);
  });
});

describe('payment declined reply', () => {
  it('records PaymentFailed with the reason, then releases the reservation and waits in ReleasingStock', async () => {
    const orderId = await orderAt('reserved');
    const r = declined(orderId);
    await sendReply(r);
    await reaches(orderId, 'PaymentFailed');
    const [, , release] = await commandsFor(orderId, 3);

    const events = await readStream(db.pool, orderId);
    const failed = paymentFailedEventSchema.parse(events[2]);
    expect(failed).toMatchObject({ version: 3, causationId: r.messageId, actor: { kind: 'system', id: 'payment-service' } });
    expect(failed.payload).toEqual({ reason: 'card_declined' });
    expect(release).toMatchObject({
      type: 'ReleaseStock',
      key: routingKeys.releaseStock,
      causationId: r.messageId,
      actor: { kind: 'system', id: 'order-service' },
      payload: { reservationId: RESERVATION },
    });
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentFailed']); // still releasing
  });

  it('keeps waiting for the release: a late payment reply or a second decline changes nothing', async () => {
    const orderId = await orderAt('reserved');
    await sendReply(declined(orderId));
    await reaches(orderId, 'PaymentFailed');
    await sendReply(paid(orderId));
    await sendReply(declined(orderId));
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentFailed']);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']);
  });
});

describe('stock released reply', () => {
  it('records StockReleased with the reservation and ends the order, sending nothing more', async () => {
    const orderId = await orderAt('reserved');
    await sendReply(declined(orderId));
    await reaches(orderId, 'PaymentFailed');
    const r = released(orderId);
    await sendReply(r);
    await reaches(orderId, 'StockReleased');
    await settled();

    const events = await readStream(db.pool, orderId);
    expect(events.map((e) => [e.version, e.type])).toEqual([
      [1, 'OrderPlaced'],
      [2, 'StockReserved'],
      [3, 'PaymentFailed'],
      [4, 'StockReleased'],
    ]);
    expect(stockReleasedEventSchema.parse(events[3])).toMatchObject({
      causationId: r.messageId,
      actor: { kind: 'system', id: 'inventory-service' },
      payload: { reservationId: RESERVATION },
    });
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']);

    const inStream = await waitFor(async () => {
      const entries = await rd.redis.xrange(rd.stream, '-', '+');
      return entries.filter(([, f]) => f[f.indexOf('streamId') + 1] === orderId && f[f.indexOf('type') + 1] === 'StockReleased').length === 1;
    });
    expect(inStream).toBe(true);
  });

  it('stays in ReleasingStock when no released reply ever arrives, which is what a dead-lettered release looks like to the saga (the dead-lettering itself is covered in inventory-service)', async () => {
    const orderId = await orderAt('reserved');
    await sendReply(declined(orderId));
    await reaches(orderId, 'PaymentFailed');
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentFailed']);
    expect(typesSent(orderId).filter((t) => t === 'ReleaseStock')).toHaveLength(1); // no automatic second attempt
  });

  it('has no second effect when the released reply arrives twice, or before any decline', async () => {
    const early = await orderAt('reserved');
    await sendReply(released(early)); // before the decline: nothing to release yet
    await settled();
    expect(await history(early)).toEqual(['OrderPlaced', 'StockReserved']);

    const orderId = await orderAt('reserved');
    await sendReply(declined(orderId));
    await reaches(orderId, 'PaymentFailed');
    const r = released(orderId);
    await sendReply(r);
    await sendReply(r);
    await sendReply(released(orderId));
    await reaches(orderId, 'StockReleased');
    await settled();
    expect((await history(orderId)).filter((t) => t === 'StockReleased')).toHaveLength(1);
  });
});

describe('sending the charge schedules the Payment deadline', () => {
  it('writes a schedule row after the charge, and the relay adds one delayed job under the order\'s deadline job id', async () => {
    const orderId = await orderAt('reserved');
    const rows = (await db.pool.query("SELECT destination, routing_key FROM outbox WHERE message->>'orderId' = $1 ORDER BY id", [orderId])).rows;
    expect(rows.map((r) => `${r.destination}:${r.routing_key}`)).toEqual([
      'rabbit:inventory.reserve',
      'rabbit:payment.charge',
      'schedule:payment-deadline',
    ]);

    const job = await waitFor(async () => deadlineQueue.getJob(paymentDeadlineJobId(orderId)));
    expect(job.data).toEqual({ orderId });
    expect(job.opts).toMatchObject({ delay: PAYMENT_DEADLINE_MS, attempts: 3, backoff: { type: 'exponential' } });
  });

  it('keeps one job per order when the schedule row is published again', async () => {
    const orderId = await orderAt('reserved');
    await waitFor(async () => deadlineQueue.getJob(paymentDeadlineJobId(orderId)));
    await db.pool.query(
      "INSERT INTO outbox (destination, routing_key, message) VALUES ('schedule', 'payment-deadline', $1)",
      [JSON.stringify({ orderId })],
    );
    await settled();
    const jobs = (await deadlineQueue.getJobs(['delayed'])).filter((j) => j.data.orderId === orderId);
    expect(jobs).toHaveLength(1);
  });

  it('schedules no deadline before the charge is sent', async () => {
    const orderId = await place();
    await settled();
    expect(await deadlineQueue.getJob(paymentDeadlineJobId(orderId))).toBeUndefined();
  });
});

describe('payment deadline fires', () => {
  it('records PaymentTimedOut and releases the reservation when the order is still awaiting payment', async () => {
    const orderId = await orderAt('reserved');
    await fireDeadline(orderId);
    const [, , release] = (await commandsFor(orderId, 3)) as [unknown, unknown, MessageEnvelope & { key: string }];

    const events = await readStream(db.pool, orderId);
    const timedOut = paymentTimedOutEventSchema.parse(events[2]);
    expect(timedOut).toMatchObject({
      version: 3,
      causationId: paymentDeadlineJobId(orderId),
      actor: { kind: 'system', id: 'payment-deadline' },
      payload: { deadlineAt: DEADLINE_AT },
    });
    expect(release).toMatchObject({
      type: 'ReleaseStock',
      key: routingKeys.releaseStock,
      causationId: paymentDeadlineJobId(orderId),
      payload: { reservationId: RESERVATION },
    });
  });

  it('ends Expired once the stock is released, recording the release and the expiry', async () => {
    const orderId = await orderAt('reserved');
    await fireDeadline(orderId);
    await commandsFor(orderId, 3);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderExpired');
    await settled();

    const events = await readStream(db.pool, orderId);
    expect(events.map((e) => [e.version, e.type])).toEqual([
      [1, 'OrderPlaced'],
      [2, 'StockReserved'],
      [3, 'PaymentTimedOut'],
      [4, 'StockReleased'],
      [5, 'OrderExpired'],
    ]);
    expect(orderExpiredEventSchema.parse(events[4]).payload).toEqual({ reason: 'payment_timeout' });
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']);
  });

  it('does nothing for an order that already moved on, however often it fires', async () => {
    const confirmed = await orderAt('confirmed');
    const paidOrder = await orderAt('paid');
    const declinedOrder = await orderAt('reserved');
    await sendReply(declined(declinedOrder));
    await reaches(declinedOrder, 'PaymentFailed');
    const before = await Promise.all([confirmed, paidOrder, declinedOrder].map(history));

    for (const id of [confirmed, paidOrder, declinedOrder]) {
      await fireDeadline(id);
      await fireDeadline(id);
    }
    await settled();
    expect(await Promise.all([confirmed, paidOrder, declinedOrder].map(history))).toEqual(before);
    expect(typesSent(confirmed)).toEqual(['ReserveStock', 'ChargePayment', 'CommitStock']);
    expect(typesSent(paidOrder)).toEqual(['ReserveStock', 'ChargePayment', 'CommitStock']);
    expect(typesSent(declinedOrder)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']);
  });

  it('releases once when it fires twice, and does nothing for an order it does not know', async () => {
    const orderId = await orderAt('reserved');
    await fireDeadline(orderId);
    await fireDeadline(orderId);
    await settled();
    expect((await history(orderId)).filter((t) => t === 'PaymentTimedOut')).toHaveLength(1);
    expect(typesSent(orderId).filter((t) => t === 'ReleaseStock')).toHaveLength(1);
    await expect(fireDeadline(randomUUID())).resolves.toBeUndefined();
  });
});

describe('late payment', () => {
  async function expiredOrder() {
    const orderId = await orderAt('reserved');
    await fireDeadline(orderId);
    await commandsFor(orderId, 3);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderExpired');
    return orderId;
  }

  it('records LatePaymentIgnored and sends a refund, without changing the state of the expired order', async () => {
    const orderId = await expiredOrder();
    const r = paid(orderId, 4_999);
    await sendReply(r);
    await reaches(orderId, 'LatePaymentIgnored');
    const [, , , refund] = await commandsFor(orderId, 4);

    const events = await readStream(db.pool, orderId);
    expect(latePaymentIgnoredEventSchema.parse(events[5])).toMatchObject({ causationId: r.messageId, payload: { paymentId: PAYMENT } });
    expect(events.map((e) => e.type)).not.toContain('PaymentSucceeded');
    const total = 2 * seedCatalogue['SKU-WIDGET']! + seedCatalogue['SKU-GADGET']!;
    expect(refund).toMatchObject({
      type: 'RefundPayment',
      key: paymentRoutingKeys.refundPayment,
      causationId: r.messageId,
      payload: { paymentId: PAYMENT, amount: total },
    });
  });

  it('records PaymentRefunded on the refund reply, still without changing the state, and sends nothing more', async () => {
    const orderId = await expiredOrder();
    await sendReply(paid(orderId));
    await reaches(orderId, 'LatePaymentIgnored');
    await sendReply(refunded(orderId));
    await reaches(orderId, 'PaymentRefunded');
    await settled();
    expect(await history(orderId)).toEqual([
      'OrderPlaced', 'StockReserved', 'PaymentTimedOut', 'StockReleased', 'OrderExpired', 'LatePaymentIgnored', 'PaymentRefunded',
    ]);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock', 'RefundPayment']);
  });

  it('refunds once however often the late payment or the refund reply is delivered', async () => {
    const orderId = await expiredOrder();
    const late = paid(orderId);
    await sendReply(late);
    await sendReply(late);
    await sendReply(paid(orderId));
    await reaches(orderId, 'LatePaymentIgnored');
    const done = refunded(orderId);
    await sendReply(done);
    await sendReply(done);
    await sendReply(refunded(orderId));
    await reaches(orderId, 'PaymentRefunded');
    await settled();
    const types = await history(orderId);
    expect(types.filter((t) => t === 'LatePaymentIgnored')).toHaveLength(1);
    expect(types.filter((t) => t === 'PaymentRefunded')).toHaveLength(1);
    expect(typesSent(orderId).filter((t) => t === 'RefundPayment')).toHaveLength(1);
  });

  it('holds the refund back until the release is done, and stays Expiring while the refund is outstanding', async () => {
    const orderId = await orderAt('reserved');
    await fireDeadline(orderId);
    await commandsFor(orderId, 3);
    await sendReply(paid(orderId)); // the late payment arrives while the release is outstanding
    await reaches(orderId, 'LatePaymentIgnored');
    await settled();
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']); // no refund yet

    await sendReply(released(orderId));
    await reaches(orderId, 'StockReleased');
    await commandsFor(orderId, 4);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock', 'RefundPayment']);

    // No refund reply arrives, as when the refund command is dead-lettered: the order does not end.
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentTimedOut', 'LatePaymentIgnored', 'StockReleased']);

    await sendReply(refunded(orderId)); // an operator replayed it
    await reaches(orderId, 'OrderExpired');
    expect(await history(orderId)).toEqual([
      'OrderPlaced', 'StockReserved', 'PaymentTimedOut', 'LatePaymentIgnored', 'StockReleased', 'PaymentRefunded', 'OrderExpired',
    ]);
  });

  it('ignores a payment success for a declined order, which is not an expiry', async () => {
    const orderId = await orderAt('reserved');
    await sendReply(declined(orderId));
    await reaches(orderId, 'PaymentFailed');
    await sendReply(paid(orderId));
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentFailed']);
  });
});

describe('duplicate and late replies', () => {
  it('has no second effect when the same reply is delivered twice', async () => {
    const orderId = await place();
    await commandsFor(orderId);
    const r = reserved(orderId);
    await sendReply(r);
    await sendReply(r);
    await reaches(orderId, 'StockReserved');
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved']);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment']);
    expect(Number((await db.pool.query('SELECT count(*) FROM inbox WHERE message_id = $1', [r.messageId])).rows[0].count)).toBe(1);
  });

  it('sends one CommitStock however often the payment reply is delivered', async () => {
    const orderId = await orderAt('reserved');
    const r = paid(orderId);
    await sendReply(r);
    await sendReply(r);
    await sendReply(paid(orderId)); // a different message for a step that already happened
    await reaches(orderId, 'PaymentSucceeded');
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentSucceeded']);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'CommitStock']);
  });

  it.each([
    ['an out-of-stock reply after the stock was reserved', (id: string) => outOfStock(id)],
    ['a commit reply before the payment', (id: string) => committed(id)],
  ])('ignores %s', async (_name, lateReply) => {
    const orderId = await orderAt('reserved');
    await sendReply(lateReply(orderId));
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved']);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment']);
    expect((await rabbit.channel.checkQueue(deadLetterQueueName(topo.queues.orderReplies))).messageCount).toBe(0);
  });

  it('ignores a duplicate commit reply after the order is confirmed', async () => {
    const orderId = await orderAt('confirmed');
    await sendReply(committed(orderId));
    await settled();
    expect((await history(orderId)).filter((t) => t === 'OrderConfirmed')).toHaveLength(1);
  });
});

describe('failures', () => {
  it('dead-letters a reply for an order that does not exist, after the retry tiers', async () => {
    const r = reserved(randomUUID());
    await sendReply(r);
    const dlq = deadLetterQueueName(topo.queues.orderReplies);
    const dead = await waitFor(async () => {
      for (;;) {
        const m = await rabbit.channel.get(dlq, { noAck: true });
        if (!m) return undefined;
        if (JSON.parse(m.content.toString()).messageId === r.messageId) return m;
      }
    }, 5000, 20);
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'order-service', 'x-attempt': 4 });
  });
});

import { randomUUID } from 'node:crypto';
import {
  messageEnvelopeSchema,
  orderConfirmedEventSchema,
  orderExpiredEventSchema,
  paymentDeadlineJobId,
  paymentTimedOutEventSchema,
  latePaymentIgnoredEventSchema,
  lateReservationIgnoredEventSchema,
  orderRejectedEventSchema,
  paymentRoutingKeys,
  paymentFailedEventSchema,
  paymentSucceededEventSchema,
  reservationDeadlineJobId,
  reservationTimedOutEventSchema,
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
  retryQueueName,
  declareTopology,
  deleteTopology,
  publishMessage,
  systemTopology,
  type Rabbit,
} from '@dop/messaging';
import { publishEvent } from '@dop/streams';
import { createTestDb, waitForDeadLetter, createTestRedis, testPrefix, testUrls, waitFor, type TestDb, type TestRedis } from '@dop/testing';
import { Redis } from 'ioredis';
import type { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCancelOrder } from './cancel-order';
import { createDeadlineHandler, createDeadlineQueue, paymentDeadline, reservationDeadline } from './deadline';
import { seedCatalogue } from './domain/catalogue';
import { ConcurrencyError, readStream } from './eventstore';
import { orderMigrations } from './migrations';
import { createPlaceOrder } from './place-order';
import { startOrderRuntime, type RunningOrderRuntime } from './runtime';

let db: TestDb;
let rd: TestRedis;
let rabbit: Rabbit;
let runtime: RunningOrderRuntime;
let bullConnection: Redis;
let deadlineQueue: Queue;
let reservationQueue: Queue;
const bullPrefix = `bull.${randomUUID().slice(0, 8)}`;
/** Far longer than any test, so a deadline only fires when a test fires it by hand. */
const PAYMENT_DEADLINE_MS = 3_600_000;
const RESERVATION_DEADLINE_MS = 7_200_000;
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
  deadlineQueue = createDeadlineQueue({ step: paymentDeadline, connection: bullConnection, prefix: bullPrefix });
  reservationQueue = createDeadlineQueue({ step: reservationDeadline, connection: bullConnection, prefix: bullPrefix });
  runtime = await startOrderRuntime({
    pool: db.pool,
    rabbit: await connectRabbit(testUrls.rabbit),
    topology: topo,
    streamPublisher: async (row) => void (await publishEvent(rd.redis, rd.stream, row.message as Parameters<typeof publishEvent>[2])),
    bullConnection,
    bullPrefix,
    paymentDeadlineMs: PAYMENT_DEADLINE_MS,
    reservationDeadlineMs: RESERVATION_DEADLINE_MS,
    relayPollMs: 20,
  });
});
afterAll(async () => {
  await runtime.stop();
  await deadlineQueue.obliterate({ force: true });
  await deadlineQueue.close();
  await reservationQueue.obliterate({ force: true });
  await reservationQueue.close();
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

const cancelOrder = (orderId: string, reason = 'customer_request') =>
  createCancelOrder({ pool: db.pool, catalogue: seedCatalogue })({ orderId, reason });

const DEADLINE_AT = '2026-12-13T10:00:30.000Z';
/** What the deadline worker does when the deadline job of an order fires. */
const fireDeadline = (orderId: string) =>
  createDeadlineHandler({ step: paymentDeadline, pool: db.pool, catalogue: seedCatalogue })({ orderId }, { deadlineAt: DEADLINE_AT, jobId: paymentDeadlineJobId(orderId) });
/** The same for the Reservation deadline. */
const fireReservationDeadline = (orderId: string) =>
  createDeadlineHandler({ step: reservationDeadline, pool: db.pool, catalogue: seedCatalogue })(
    { orderId },
    { deadlineAt: DEADLINE_AT, jobId: reservationDeadlineJobId(orderId) },
  );
/** A deadline job that loses the version check fails that attempt, and BullMQ runs the next one. */
async function withRetry(fire: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fire();
    } catch (err) {
      if (!(err instanceof ConcurrencyError) || attempt >= 3) throw err;
    }
  }
}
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

  it('writes the command and its deadline in the same transaction as the event: all rows exist, after the event', async () => {
    const orderId = await place();
    const rows = (await db.pool.query("SELECT destination, routing_key FROM outbox WHERE message->>'streamId' = $1 OR message->>'orderId' = $1 ORDER BY id", [orderId])).rows;
    expect(rows.map((r) => `${r.destination}:${r.routing_key}`)).toEqual(['stream:orders.events', 'rabbit:inventory.reserve', 'schedule:reservation-deadline']);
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
      'schedule:reservation-deadline',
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

  it('schedules no Payment deadline before the charge is sent', async () => {
    const orderId = await place();
    await settled();
    expect(await deadlineQueue.getJob(paymentDeadlineJobId(orderId))).toBeUndefined();
  });
});

describe('placing an order schedules its Reservation deadline', () => {
  it('as one delayed job, however often it is published', async () => {
    const orderId = await place();
    const job = await waitFor(async () => reservationQueue.getJob(reservationDeadlineJobId(orderId)));
    expect(job.data).toEqual({ orderId });
    expect(job.opts).toMatchObject({ delay: RESERVATION_DEADLINE_MS, attempts: 3, backoff: { type: 'exponential' } });

    await db.pool.query("INSERT INTO outbox (destination, routing_key, message) VALUES ('schedule', 'reservation-deadline', $1)", [JSON.stringify({ orderId })]);
    await settled();
    expect((await reservationQueue.getJobs(['delayed'])).filter((j) => j.data.orderId === orderId)).toHaveLength(1);
  });
});

describe('Reservation deadline fires', () => {
  it('expires an order still waiting for its stock, recording the timeout and the end together, and sends nothing', async () => {
    const orderId = await place();
    await commandsFor(orderId);
    await fireReservationDeadline(orderId);
    await fireReservationDeadline(orderId); // a second time changes nothing
    await settled();
    const events = await readStream(db.pool, orderId);
    expect(events.map((e) => e.type)).toEqual(['OrderPlaced', 'ReservationTimedOut', 'OrderExpired']);
    expect(reservationTimedOutEventSchema.parse(events[1])).toMatchObject({
      causationId: reservationDeadlineJobId(orderId),
      actor: { kind: 'system', id: 'reservation-deadline' },
      payload: { deadlineAt: DEADLINE_AT },
    });
    expect(orderExpiredEventSchema.parse(events[2]).payload).toEqual({ reason: 'reservation_timeout' });
    expect(typesSent(orderId)).toEqual(['ReserveStock']);
  });

  it('releases a Late reservation once, however often the replies arrive, and the order stays expired', async () => {
    const orderId = await place();
    await fireReservationDeadline(orderId);
    const late = reserved(orderId);
    await sendReply(late);
    await sendReply(late);
    await sendReply(reserved(orderId));
    const [, release] = await commandsFor(orderId, 2);
    expect(release).toMatchObject({ type: 'ReleaseStock', key: routingKeys.releaseStock, causationId: late.messageId, payload: { reservationId: RESERVATION } });
    await sendReply(released(orderId));
    await sendReply(released(orderId));
    await reaches(orderId, 'StockReleased');
    await settled();
    const events = await readStream(db.pool, orderId);
    expect(events.map((e) => e.type)).toEqual(['OrderPlaced', 'ReservationTimedOut', 'OrderExpired', 'LateReservationIgnored', 'StockReleased']);
    expect(lateReservationIgnoredEventSchema.parse(events[3]).payload).toEqual({ reservationId: RESERVATION });
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ReleaseStock']);
  });

  it('records nothing for a late out-of-stock answer', async () => {
    const orderId = await place();
    await fireReservationDeadline(orderId);
    await sendReply(outOfStock(orderId));
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'ReservationTimedOut', 'OrderExpired']);
  });

  it('does nothing for an order that moved on, or that it does not know', async () => {
    const waiting = await orderAt('reserved');
    const confirmed = await orderAt('confirmed');
    const before = await Promise.all([waiting, confirmed].map(history));
    for (const id of [waiting, confirmed]) await fireReservationDeadline(id);
    await settled();
    expect(await Promise.all([waiting, confirmed].map(history))).toEqual(before);
    await expect(fireReservationDeadline(randomUUID())).resolves.toBeUndefined();
  });

  it('ends a cancelled order that still waited for its stock, and releases a Late reservation once', async () => {
    const orderId = await place();
    await commandsFor(orderId);
    await cancelOrder(orderId, 'changed my mind');
    await fireReservationDeadline(orderId);
    await fireReservationDeadline(orderId);
    expect(await history(orderId)).toEqual(['OrderPlaced', 'CancellationRequested', 'ReservationTimedOut', 'OrderCancelled']);
    expect((await readStream(db.pool, orderId))[3]!.payload).toEqual({ reason: 'changed my mind' });

    await sendReply(reserved(orderId));
    await sendReply(reserved(orderId));
    await commandsFor(orderId, 2);
    await sendReply(released(orderId));
    await reaches(orderId, 'StockReleased');
    await settled();
    expect((await history(orderId)).slice(4)).toEqual(['LateReservationIgnored', 'StockReleased']);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ReleaseStock']);
  });

  it('leaves a cancelled order alone when its stock was reserved in time', async () => {
    const orderId = await place();
    await commandsFor(orderId);
    await cancelOrder(orderId);
    await sendReply(reserved(orderId));
    await commandsFor(orderId, 2);
    await fireReservationDeadline(orderId);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderCancelled');
    expect(await history(orderId)).toEqual(['OrderPlaced', 'CancellationRequested', 'StockReserved', 'StockReleased', 'OrderCancelled']);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ReleaseStock']);
  });

  it('together with a cancel: the order ends Cancelled, or it expires and the cancel is refused', async () => {
    const orders = await Promise.all(Array.from({ length: 12 }, () => place()));
    const outcomes = await Promise.all(
      orders.map(async (id) => {
        const [asked] = await Promise.all([
          cancelOrder(id).then(() => 'accepted', (e: unknown) => (e as { code?: string }).code),
          withRetry(() => fireReservationDeadline(id)),
        ]);
        return asked;
      }),
    );
    for (const [i, id] of orders.entries()) {
      expect(await history(id)).toEqual(
        outcomes[i] === 'accepted'
          ? ['OrderPlaced', 'CancellationRequested', 'ReservationTimedOut', 'OrderCancelled']
          : ['OrderPlaced', 'ReservationTimedOut', 'OrderExpired'],
      );
      expect(['accepted', 'order_not_cancellable']).toContain(outcomes[i]);
    }
  });

  it('together with the reserved reply: the order carries on, or it expires and the stock is released once', async () => {
    const orders = await Promise.all(Array.from({ length: 12 }, () => place()));
    await Promise.all(orders.map((id) => commandsFor(id)));
    await Promise.all(orders.flatMap((id) => [withRetry(() => fireReservationDeadline(id)), sendReply(reserved(id))]));
    for (const id of orders) await commandsFor(id, 2);
    await settled();
    for (const id of orders) {
      const types = await history(id);
      if (types.includes('StockReserved')) {
        expect(types).toEqual(['OrderPlaced', 'StockReserved']);
        expect(typesSent(id)).toEqual(['ReserveStock', 'ChargePayment']);
      } else {
        expect(types).toEqual(['OrderPlaced', 'ReservationTimedOut', 'OrderExpired', 'LateReservationIgnored']);
        expect(typesSent(id)).toEqual(['ReserveStock', 'ReleaseStock']);
      }
    }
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

describe('cancelling an order', () => {
  it('from Placed: waits for the reserve reply, then releases the stock without charging, and ends Cancelled', async () => {
    const orderId = await place();
    await commandsFor(orderId);
    await cancelOrder(orderId, 'changed my mind');
    await settled();
    expect(typesSent(orderId)).toEqual(['ReserveStock']); // the cancel sends nothing: the reply is still awaited

    await sendReply(reserved(orderId));
    await commandsFor(orderId, 2);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ReleaseStock']);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderCancelled');

    const events = await readStream(db.pool, orderId);
    expect(events.map((e) => [e.version, e.type])).toEqual([
      [1, 'OrderPlaced'],
      [2, 'CancellationRequested'],
      [3, 'StockReserved'],
      [4, 'StockReleased'],
      [5, 'OrderCancelled'],
    ]);
    expect(events[4]).toMatchObject({ payload: { reason: 'changed my mind' } });
    await settled();
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ReleaseStock']);
  });

  it('from Placed: ends Cancelled when the stock turns out to be out, with nothing to compensate', async () => {
    const orderId = await place([{ sku: 'SKU-SOLDOUT', qty: 1 }]);
    await commandsFor(orderId);
    await cancelOrder(orderId);
    await sendReply(outOfStock(orderId));
    await reaches(orderId, 'OrderCancelled');
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'CancellationRequested', 'OrderCancelled']);
    expect(typesSent(orderId)).toEqual(['ReserveStock']);
  });

  it('from StockReserved with the payment taken in time: refunds first, then releases, then ends Cancelled', async () => {
    const orderId = await orderAt('reserved');
    await cancelOrder(orderId);
    await sendReply(paid(orderId, 4_999));
    await commandsFor(orderId, 3);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'RefundPayment']);

    await sendReply(released(orderId)); // the release is not asked for yet, so its reply is not accepted
    await settled();
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'RefundPayment']);

    await sendReply(refunded(orderId));
    await commandsFor(orderId, 4);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'RefundPayment', 'ReleaseStock']);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderCancelled');
    expect(await history(orderId)).toEqual([
      'OrderPlaced', 'StockReserved', 'CancellationRequested', 'PaymentSucceeded', 'PaymentRefunded', 'StockReleased', 'OrderCancelled',
    ]);
  });

  it('from StockReserved with a decline: releases the stock only, and ends Cancelled', async () => {
    const orderId = await orderAt('reserved');
    await cancelOrder(orderId);
    await sendReply(declined(orderId));
    await commandsFor(orderId, 3);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderCancelled');
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'CancellationRequested', 'PaymentFailed', 'StockReleased', 'OrderCancelled']);
  });

  it('from StockReserved when the payment never answers: the deadline ends the wait, a late payment is refunded after the release', async () => {
    const orderId = await orderAt('reserved', 'timeout');
    await cancelOrder(orderId);
    await fireDeadline(orderId);
    await commandsFor(orderId, 3);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']);

    await sendReply(paid(orderId)); // late: the order stopped waiting
    await reaches(orderId, 'LatePaymentIgnored');
    await settled();
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']); // the release is still outstanding

    await sendReply(released(orderId));
    await commandsFor(orderId, 4);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock', 'RefundPayment']);
    expect(await history(orderId)).not.toContain('OrderCancelled'); // the refund is still due
    await sendReply(refunded(orderId));
    await reaches(orderId, 'OrderCancelled');
    expect(await history(orderId)).toEqual([
      'OrderPlaced', 'StockReserved', 'CancellationRequested', 'PaymentTimedOut', 'LatePaymentIgnored', 'StockReleased', 'PaymentRefunded', 'OrderCancelled',
    ]);
  });

  it('from Paid: waits for the commit reply, then refunds, then releases the committed stock, and never confirms', async () => {
    const orderId = await orderAt('paid');
    await cancelOrder(orderId);
    await settled();
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'CommitStock']);

    await sendReply(committed(orderId));
    await commandsFor(orderId, 4);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'CommitStock', 'RefundPayment']);
    await sendReply(refunded(orderId));
    await commandsFor(orderId, 5);
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'CommitStock', 'RefundPayment', 'ReleaseStock']);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderCancelled');
    expect(await history(orderId)).toEqual([
      'OrderPlaced', 'StockReserved', 'PaymentSucceeded', 'CancellationRequested', 'StockCommitted', 'PaymentRefunded', 'StockReleased', 'OrderCancelled',
    ]);
  });

  it('stays Cancelling for as long as a compensation gets no reply, as when its command is dead-lettered', async () => {
    const orderId = await orderAt('paid');
    await cancelOrder(orderId);
    await sendReply(committed(orderId));
    await commandsFor(orderId, 4); // the refund is out and gets no reply
    await settled();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentSucceeded', 'CancellationRequested', 'StockCommitted']);
    expect(typesSent(orderId).filter((t) => t === 'RefundPayment')).toHaveLength(1); // no automatic second attempt

    await sendReply(refunded(orderId)); // an operator replayed it
    await commandsFor(orderId, 5);
    expect(typesSent(orderId).at(-1)).toBe('ReleaseStock');
  });

  it('refunds a payment that succeeds after the order was cancelled, which stays Cancelled', async () => {
    const orderId = await orderAt('reserved', 'timeout');
    await cancelOrder(orderId);
    await sendReply(declined(orderId)); // the order stops waiting for the payment
    await commandsFor(orderId, 3);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderCancelled');

    await sendReply(paid(orderId));
    await reaches(orderId, 'LatePaymentIgnored');
    await commandsFor(orderId, 4);
    expect(typesSent(orderId).at(-1)).toBe('RefundPayment');
    await sendReply(refunded(orderId));
    await reaches(orderId, 'PaymentRefunded');
    expect((await history(orderId)).filter((t) => t === 'OrderCancelled')).toHaveLength(1);
    expect((await history(orderId)).at(-1)).toBe('PaymentRefunded');
  });

  it('compensates once when the cancel or a reply is delivered more than once', async () => {
    const orderId = await orderAt('paid');
    await cancelOrder(orderId);
    await cancelOrder(orderId);
    const done = committed(orderId);
    await sendReply(done);
    await sendReply(done);
    await sendReply(committed(orderId));
    await commandsFor(orderId, 4);
    const refund = refunded(orderId);
    await sendReply(refund);
    await sendReply(refund);
    await commandsFor(orderId, 5);
    const release = released(orderId);
    await sendReply(release);
    await sendReply(release);
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderCancelled');
    await settled();
    expect(typesSent(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'CommitStock', 'RefundPayment', 'ReleaseStock']);
    const types = await history(orderId);
    for (const once of ['CancellationRequested', 'StockCommitted', 'PaymentRefunded', 'StockReleased', 'OrderCancelled']) {
      expect(types.filter((t) => t === once)).toHaveLength(1);
    }
  });
});

describe('a cancel racing a reply', () => {
  /** Drive a cancelled order to its end from whatever the saga sent, as the services would. */
  async function finish(orderId: string) {
    await waitFor(async () => typesSent(orderId).some((t) => t === 'ChargePayment' || t === 'ReleaseStock'));
    if (typesSent(orderId).includes('ChargePayment')) await sendReply(declined(orderId));
    await waitFor(async () => typesSent(orderId).includes('ReleaseStock'));
    await sendReply(released(orderId));
    await reaches(orderId, 'OrderCancelled');
  }

  it('records the cancel and the reply in one order either way, and compensates exactly once', async () => {
    const orders = await Promise.all(Array.from({ length: 12 }, () => place()));
    await Promise.all(orders.map((id) => commandsFor(id)));

    // Both arrive together: whichever the version check lets in first, the other re-decides against it.
    await Promise.all(orders.flatMap((id) => [cancelOrder(id), sendReply(reserved(id))]));
    for (const id of orders) await finish(id);

    for (const id of orders) {
      const types = await history(id);
      expect(types.filter((t) => t === 'CancellationRequested')).toHaveLength(1);
      expect(types.filter((t) => t === 'StockReserved')).toHaveLength(1);
      expect(types.filter((t) => t === 'StockReleased')).toHaveLength(1);
      expect(types.filter((t) => t === 'OrderCancelled')).toHaveLength(1);
      expect(typesSent(id).filter((t) => t === 'ReleaseStock')).toHaveLength(1);
      expect(typesSent(id)).not.toContain('RefundPayment');
      const versions = (await readStream(db.pool, id)).map((e) => e.version);
      expect(versions).toEqual(versions.map((_, i) => i + 1)); // no gap, no duplicate
    }
  });
});

describe('a cancel racing the other replies', () => {
  const settle = async (ids: string[]) => {
    for (const id of ids) await waitFor(async () => (await history(id)).includes('CancellationRequested'));
  };
  const count = (list: string[], type: string) => list.filter((t) => t === type).length;

  it('cancel and the payment reply together: the payment is refunded once if it was taken, and the order ends Cancelled', async () => {
    const orders = await Promise.all(Array.from({ length: 10 }, () => orderAt('reserved')));
    await Promise.all(orders.flatMap((id) => [cancelOrder(id), sendReply(paid(id))]));
    await settle(orders);
    for (const id of orders) {
      // whichever won, a payment taken is refunded before the release
      await waitFor(async () => typesSent(id).includes('RefundPayment'));
      await sendReply(refunded(id));
      await waitFor(async () => typesSent(id).includes('ReleaseStock'));
      await sendReply(released(id));
      await reaches(id, 'OrderCancelled');
      const types = await history(id);
      expect(count(types, 'CancellationRequested')).toBe(1);
      expect(count(types, 'PaymentRefunded')).toBe(1);
      expect(count(types, 'OrderCancelled')).toBe(1);
      expect(count(typesSent(id), 'RefundPayment')).toBe(1);
      expect(count(typesSent(id), 'ReleaseStock')).toBe(1);
      const versions = (await readStream(db.pool, id)).map((e) => e.version);
      expect(versions).toEqual(versions.map((_, i) => i + 1));
    }
  });

  it('cancel and the commit reply together: the order is Confirmed and the cancel refused, or cancelled with the committed stock released', async () => {
    const orders = await Promise.all(Array.from({ length: 10 }, () => orderAt('paid')));
    const results = await Promise.all(orders.flatMap((id) => [cancelOrder(id).then(() => 'cancelled', (e: unknown) => (e as { code?: string }).code), sendReply(committed(id))]));
    await Promise.all(orders.map((id) => waitFor(async () => (await history(id)).includes('StockCommitted'))));
    await settled();
    expect(results.filter((r) => typeof r === 'string' && r !== 'cancelled' && r !== 'order_not_cancellable')).toEqual([]);

    for (const id of orders) {
      const types = await history(id);
      if (types.includes('CancellationRequested')) {
        // cancel won the version check: no confirmation, a refund then a release of the committed stock
        expect(types).not.toContain('OrderConfirmed');
        await waitFor(async () => typesSent(id).includes('RefundPayment'));
        await sendReply(refunded(id));
        await waitFor(async () => typesSent(id).includes('ReleaseStock'));
        await sendReply(released(id));
        await reaches(id, 'OrderCancelled');
        expect(count(typesSent(id), 'ReleaseStock')).toBe(1);
      } else {
        // the commit reply won: the order is Confirmed, so the cancel was refused
        expect(types).toContain('OrderConfirmed');
        expect(typesSent(id)).not.toContain('RefundPayment');
      }
    }
  });

  it('cancel and the Payment deadline together: the cancel wins and the order ends Cancelled, or the deadline wins and the cancel is refused while the order expires', async () => {
    const orders = await Promise.all(Array.from({ length: 10 }, () => orderAt('reserved', 'hang')));
    const results = await Promise.all(
      orders.flatMap((id) => [cancelOrder(id).then(() => 'cancelled', (e: unknown) => (e as { code?: string }).code), withRetry(() => fireDeadline(id))]),
    );
    expect(results.filter((r) => typeof r === 'string' && r !== 'cancelled' && r !== 'order_not_cancellable')).toEqual([]);

    for (const id of orders) {
      await waitFor(async () => typesSent(id).includes('ReleaseStock'));
      await sendReply(released(id));
      const types = await waitFor(async () => {
        const t = await history(id);
        return t.includes('OrderCancelled') || t.includes('OrderExpired') ? t : undefined;
      });
      expect(count(types, 'PaymentTimedOut')).toBe(1); // the deadline ended the wait, whichever came first
      expect(count(types, 'StockReleased')).toBe(1);
      expect(count(typesSent(id), 'ReleaseStock')).toBe(1);
      // the order ends in exactly one of the two ways
      expect(count(types, 'OrderCancelled') + count(types, 'OrderExpired')).toBe(1);
      expect(types.includes('CancellationRequested')).toBe(types.includes('OrderCancelled'));
    }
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
  it('sends a reply whose handling keeps failing through all three retry tiers to the DLQ, and handles it once the fault clears', async () => {
    const orderId = await orderAt('reserved');
    const r = paid(orderId);
    // Fault injection for this reply only: the inbox insert fails for its message id, and every failed attempt is counted.
    await db.pool.query(`
      CREATE TABLE IF NOT EXISTS injected_faults (message_id text PRIMARY KEY);
      CREATE SEQUENCE IF NOT EXISTS fault_hits;
      CREATE OR REPLACE FUNCTION fail_injected() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM injected_faults WHERE message_id = NEW.message_id) THEN
          PERFORM nextval('fault_hits');
          RAISE EXCEPTION 'injected fault';
        END IF;
        RETURN NEW;
      END $$;
      DROP TRIGGER IF EXISTS inject_fault ON inbox;
      CREATE TRIGGER inject_fault BEFORE INSERT ON inbox FOR EACH ROW EXECUTE FUNCTION fail_injected();
    `);
    await db.pool.query('INSERT INTO injected_faults VALUES ($1)', [r.messageId]);
    const hitsBefore = Number((await db.pool.query('SELECT last_value, is_called FROM fault_hits')).rows[0].is_called ? (await db.pool.query('SELECT last_value FROM fault_hits')).rows[0].last_value : 0);
    await sendReply(r);

    const dead = await waitForDeadLetter(rabbit.channel, deadLetterQueueName(topo.queues.orderReplies), r.messageId);
    const hits = Number((await db.pool.query('SELECT last_value FROM fault_hits')).rows[0].last_value);
    expect(hits - hitsBefore).toBe(4); // 1 delivery + 3 retries
    expect(dead.properties.headers).toMatchObject({ 'x-attempt': 4, 'x-failed-service': 'order-service', 'x-failure-reason': 'injected fault' });
    expect(Date.parse(dead.properties.headers!['x-failed-at'])).not.toBeNaN();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved']); // nothing was recorded

    await db.pool.query('DELETE FROM injected_faults WHERE message_id = $1', [r.messageId]);
    await sendReply(r); // the operator's replay: the same message, now handled
    await reaches(orderId, 'PaymentSucceeded');
  });

  it('dead-letters a reply for an order that does not exist, after the retry tiers', async () => {
    const r = reserved(randomUUID());
    await sendReply(r);
    const dead = await waitForDeadLetter(rabbit.channel, deadLetterQueueName(topo.queues.orderReplies), r.messageId);
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'order-service', 'x-attempt': 4 });
  });
});

describe('replies it cannot read', () => {
  const unreadable: [string, (r: MessageEnvelope) => object, string | RegExp][] = [
    ['a payload of the wrong shape', (r) => ({ ...r, payload: { reservationId: 'not-a-uuid' } }), /^invalid message: payload\.reservationId/],
    ['a type no reply has', (r) => ({ ...r, type: 'StockTeleported' }), 'unknown message type "StockTeleported"'],
    ['a schema version it cannot read', (r) => ({ ...r, schemaVersion: 2 }), 'unsupported schemaVersion 2'],
  ];

  it.each(unreadable)('sends %s straight to the DLQ, untried, and leaves the order alone', async (_name, make, reason) => {
    const orderId = await orderAt('reserved');
    const r = reserved(orderId);
    const bad = make(r) as MessageEnvelope;
    await publishMessage(rabbit.channel, topo.exchanges.replies, replyKeys.StockReserved!, bad);

    const dead = await waitForDeadLetter(rabbit.channel, deadLetterQueueName(topo.queues.orderReplies), r.messageId);
    expect(dead.properties.headers).toMatchObject({
      'x-attempt': 1,
      'x-failed-service': 'order-service',
      'x-original-queue': topo.queues.orderReplies,
    });
    expect(String(dead.properties.headers!['x-failure-reason'])).toMatch(reason instanceof RegExp ? reason : new RegExp(`^${reason}$`));
    expect(Date.parse(dead.properties.headers!['x-failed-at'])).not.toBeNaN();
    expect(JSON.parse(dead.content.toString())).toEqual(bad);
    for (let tier = 1; tier <= 3; tier++) expect((await rabbit.channel.checkQueue(retryQueueName(topo.queues.orderReplies, tier))).messageCount).toBe(0);
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved']);
  });
});

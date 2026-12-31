import { randomUUID } from 'node:crypto';
import { PAYMENT_DEADLINE_QUEUE, paymentDeadlineJobId, reservationDeadlineJobId, type MessageEnvelope, type SimulationMode } from '@dop/contracts';
import { connectRabbit, createMessage, declareTopology, deleteTopology, publishMessage, systemTopology, type Rabbit } from '@dop/messaging';
import { createTestDb, createTestRedis, testPrefix, testUrls, waitFor, type TestDb, type TestRedis } from '@dop/testing';
import type { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDeadlineHandler, createDeadlineQueue, paymentDeadline, reservationDeadline, schedulePublisher, startDeadlineWorker } from './deadline';
import { seedCatalogue } from './domain/catalogue';
import { readStream } from './eventstore';
import { orderMigrations } from './migrations';
import { createPlaceOrder } from './place-order';
import { startOrderRuntime, type RunningOrderRuntime } from './runtime';

/** The real thing: the relay schedules a BullMQ job and the worker fires it, on a short deadline. */
const DEADLINE_MS = 400;
/** Longer, so that the orders below that are answered never race it. */
const RESERVATION_DEADLINE_MS = 2000;

let db: TestDb;
let rd: TestRedis;
let rabbit: Rabbit;
let runtime: RunningOrderRuntime;
let bull: Redis;
let queue: Queue;
let reservations: Queue;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });
const bullPrefix = `bull.${randomUUID().slice(0, 8)}`;
const sent: MessageEnvelope[] = [];

beforeAll(async () => {
  db = await createTestDb(testUrls.orders, orderMigrations());
  rd = createTestRedis();
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  for (const q of [topo.queues.inventoryCommands, topo.queues.paymentCommands]) {
    await rabbit.channel.consume(q, (m) => void (m && sent.push(JSON.parse(m.content.toString()))), { noAck: true });
  }
  bull = new Redis(testUrls.redis, { maxRetriesPerRequest: null });
  queue = createDeadlineQueue({ step: paymentDeadline, connection: bull, prefix: bullPrefix });
  reservations = createDeadlineQueue({ step: reservationDeadline, connection: bull, prefix: bullPrefix });
  runtime = await startOrderRuntime({
    pool: db.pool,
    rabbit: await connectRabbit(testUrls.rabbit),
    topology: topo,
    streamPublisher: async () => undefined,
    bullConnection: bull,
    bullPrefix,
    paymentDeadlineMs: DEADLINE_MS,
    reservationDeadlineMs: RESERVATION_DEADLINE_MS,
    relayPollMs: 20,
  });
});
afterAll(async () => {
  await runtime.stop();
  await queue.obliterate({ force: true });
  await queue.close();
  await reservations.obliterate({ force: true });
  await reservations.close();
  bull.disconnect();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await rd.drop();
  await db.drop();
});

const history = async (orderId: string) => (await readStream(db.pool, orderId)).map((e) => e.type);
const sentTypes = (orderId: string) => sent.filter((m) => m.orderId === orderId).map((m) => m.type);

async function reservedOrder(simulate: SimulationMode = 'hang') {
  const { orderId } = await createPlaceOrder({ pool: db.pool, catalogue: seedCatalogue })({
    idempotencyKey: randomUUID(),
    lines: [{ sku: 'SKU-WIDGET', qty: 1 }],
    simulate,
  });
  await waitFor(async () => sentTypes(orderId).includes('ReserveStock'));
  await publishMessage(
    rabbit.channel,
    topo.exchanges.replies,
    'inventory.reserved',
    createMessage({
      type: 'StockReserved',
      orderId,
      correlationId: orderId,
      causationId: null,
      actor: { kind: 'system', id: 'inventory-service' },
      payload: { reservationId: randomUUID() },
    }),
  );
  await waitFor(async () => sentTypes(orderId).includes('ChargePayment'));
  return orderId;
}

describe('the Payment deadline, end to end through BullMQ', () => {
  it('fires after the deadline on an order that never got a payment answer, and starts the release', async () => {
    const startedAt = Date.now();
    const orderId = await reservedOrder();
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved']); // not yet

    await waitFor(async () => (await history(orderId)).includes('PaymentTimedOut'), 5000, 25);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(DEADLINE_MS);
    await waitFor(async () => sentTypes(orderId).includes('ReleaseStock'));
    expect(sentTypes(orderId)).toEqual(['ReserveStock', 'ChargePayment', 'ReleaseStock']);
    const timedOut = (await readStream(db.pool, orderId))[2]!;
    expect(timedOut).toMatchObject({ actor: { id: 'payment-deadline' }, causationId: paymentDeadlineJobId(orderId) });
  });

  it('does nothing when the order was declined before the deadline', async () => {
    const orderId = await reservedOrder('decline');
    await publishMessage(
      rabbit.channel,
      topo.exchanges.replies,
      'payment.declined',
      createMessage({
        type: 'PaymentDeclined',
        orderId,
        correlationId: orderId,
        causationId: null,
        actor: { kind: 'system', id: 'payment-service' },
        payload: { reason: 'card_declined' },
      }),
    );
    await waitFor(async () => (await history(orderId)).includes('PaymentFailed'));
    // the deadline job is still due: wait until it has fired and completed
    const job = await waitFor(async () => queue.getJob(paymentDeadlineJobId(orderId)));
    await waitFor(async () => (await job.isCompleted()) || (await job.isFailed()), 5000, 25);
    expect(await job.isCompleted()).toBe(true);
    expect(await history(orderId)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentFailed']);
  });
});

describe('the Reservation deadline, end to end through BullMQ', () => {
  it('expires an order that inventory-service never answered', async () => {
    const startedAt = Date.now();
    const { orderId } = await createPlaceOrder({ pool: db.pool, catalogue: seedCatalogue })({ idempotencyKey: randomUUID(), lines: [{ sku: 'SKU-WIDGET', qty: 1 }], simulate: 'success' });
    await waitFor(async () => (await history(orderId)).includes('OrderExpired'), 8000, 25);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(RESERVATION_DEADLINE_MS);
    expect(await history(orderId)).toEqual(['OrderPlaced', 'ReservationTimedOut', 'OrderExpired']);
    expect((await readStream(db.pool, orderId))[1]).toMatchObject({ actor: { id: 'reservation-deadline' }, causationId: reservationDeadlineJobId(orderId) });
    expect(await queue.getJob(paymentDeadlineJobId(orderId))).toBeUndefined(); // nothing was charged
  });
});

describe('retrying a deadline job', () => {
  let worker: Worker;

  it('is tried 3 times in all: a handler that fails twice succeeds on the third attempt, one that always fails ends in the failed set', async () => {
    // A second queue on its own prefix, so the runtime's worker does not pick these jobs up.
    const prefix = `bull.${randomUUID().slice(0, 8)}`;
    const q = createDeadlineQueue({ step: paymentDeadline, connection: bull, prefix });
    const attempts = new Map<string, number>();
    const handler = (async (job: { orderId: string }) => {
      const n = (attempts.get(job.orderId) ?? 0) + 1;
      attempts.set(job.orderId, n);
      if (job.orderId === flakyOrder || job.orderId === brokenOrder) {
        if (job.orderId === brokenOrder || n < 3) throw new Error('database unavailable');
      }
    }) as ReturnType<typeof createDeadlineHandler>;
    const flakyOrder = randomUUID();
    const brokenOrder = randomUUID();
    worker = startDeadlineWorker({ step: paymentDeadline, connection: bull, prefix, handler });
    try {
      // The jobs are added by the publisher the relay uses, so its attempts and backoff are what is tested.
      const publish = schedulePublisher(q, { step: paymentDeadline, delayMs: 1, backoffMs: 20 });
      for (const orderId of [flakyOrder, brokenOrder]) {
        await publish({ id: 0, destination: 'schedule', routingKey: PAYMENT_DEADLINE_QUEUE, message: { orderId } });
      }
      const flaky = await waitFor(async () => q.getJob(paymentDeadlineJobId(flakyOrder)));
      await waitFor(async () => flaky.isCompleted(), 5000, 25);
      expect(attempts.get(flakyOrder)).toBe(3);

      const broken = await waitFor(async () => q.getJob(paymentDeadlineJobId(brokenOrder)));
      await waitFor(async () => broken.isFailed(), 5000, 25);
      expect(attempts.get(brokenOrder)).toBe(3);
      // it stays in the failed set with its failure context; read the job again, the one above predates the failure
      const stuck = (await q.getJob(paymentDeadlineJobId(brokenOrder)))!;
      expect(stuck).toMatchObject({ attemptsMade: 3, failedReason: 'database unavailable' });
      expect(stuck.opts).toMatchObject({ attempts: 3, backoff: { type: 'exponential' } });
      expect((await q.getFailed()).map((j) => j.id)).toContain(paymentDeadlineJobId(brokenOrder));
    } finally {
      await worker.close();
      await q.obliterate({ force: true });
      await q.close();
    }
  });
});

describe('a deadline job that cannot be read', () => {
  it.each([paymentDeadline, reservationDeadline])('is not retried on $queue: it goes to the failed set after one attempt, and the handler never runs', async (step) => {
    const prefix = `bull.${randomUUID().slice(0, 8)}`;
    const q = createDeadlineQueue({ step, connection: bull, prefix });
    let calls = 0;
    const handler = (async () => {
      calls++;
    }) as unknown as ReturnType<typeof createDeadlineHandler>;
    const worker = startDeadlineWorker({ step, connection: bull, prefix, handler });
    try {
      const id = step.jobId('unreadable');
      await q.add(step.queue, { orderId: 'not-a-uuid' }, { jobId: id, attempts: 3, backoff: { type: 'exponential', delay: 10 } });
      await waitFor(async () => (await (await q.getJob(id))?.isFailed()) === true, 5000, 25);
      const job = (await q.getJob(id))!; // read again: the job as it is now it has failed
      expect(job.attemptsMade).toBe(1);
      expect(job.failedReason).toBeTruthy();
      expect(calls).toBe(0);
    } finally {
      await worker.close();
      await q.obliterate({ force: true });
      await q.close();
    }
  });
});

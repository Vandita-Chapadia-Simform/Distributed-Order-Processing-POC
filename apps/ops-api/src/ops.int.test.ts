import { randomUUID } from 'node:crypto';
import {
  auditResponseSchema,
  deadLettersResponseSchema,
  MAX_REPLAYS,
  OPERATOR_HEADER,
  replayResponseSchema,
  statsResponseSchema,
  type DeadLetter,
} from '@dop/contracts';
import { connectRabbit, consumeQueue, declareTopology, deleteTopology, deadLetterQueueName, publishMessage, retryQueueName, systemTopology, type Rabbit } from '@dop/messaging';
import { createTestApp, createTestRedis, testPrefix, testUrls, waitFor, type TestApp, type TestRedis } from '@dop/testing';
import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { createOps, type Ops } from './ops';

const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });
const inventoryDlq = deadLetterQueueName(topo.queues.inventoryCommands);
const paymentDlq = deadLetterQueueName(topo.queues.paymentCommands);
const repliesDlq = deadLetterQueueName(topo.queues.orderReplies);
const bullPrefix = `bull.${randomUUID().slice(0, 8)}`;
const OPERATOR = { [OPERATOR_HEADER]: 'op-ada' };

let rabbit: Rabbit;
let ops: Ops;
let rd: TestRedis;
let bull: Redis;
let app: TestApp;
let sendEmail: Queue;
let deadline: Queue;
let reservation: Queue;

beforeAll(async () => {
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  rd = createTestRedis();
  bull = new Redis(testUrls.redis, { maxRetriesPerRequest: null });
  sendEmail = new Queue('send-email', { connection: bull, prefix: bullPrefix });
  deadline = new Queue('payment-deadline', { connection: bull, prefix: bullPrefix });
  reservation = new Queue('reservation-deadline', { connection: bull, prefix: bullPrefix });
  ops = createOps({
    channel: rabbit.channel,
    redis: rd.redis,
    auditStream: rd.stream,
    topology: topo,
    jobQueues: [
      { name: 'payment-deadline', service: 'order-service' },
      { name: 'reservation-deadline', service: 'order-service' },
      { name: 'send-email', service: 'notification-service' },
    ],
    bullConnection: bull,
    bullPrefix,
  });
  app = await createTestApp(buildApp({ serviceName: 'ops-api', ops }));
});
afterAll(async () => {
  await app.close();
  await ops.close();
  await sendEmail.obliterate({ force: true });
  await deadline.obliterate({ force: true });
  await reservation.obliterate({ force: true });
  await reservation.close();
  await sendEmail.close();
  await deadline.close();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await rd.redis.del(`${bullPrefix}:replays`);
  bull.disconnect();
  await rd.drop();
});

// ---------------------------------------------------------------- helpers

interface Parked {
  messageId: string;
  body: Record<string, unknown>;
}

/** Park a message in a DLQ as the consumers do: the failure headers, and where it came from. */
async function park(dlq: string, over: { headers?: Record<string, unknown>; body?: Record<string, unknown> } = {}): Promise<Parked> {
  const messageId = randomUUID();
  const body = { messageId, type: 'ReleaseStock', orderId: randomUUID(), ...over.body };
  const work = dlq.replace(/\.dlq$/, '');
  rabbit.channel.sendToQueue(dlq, Buffer.from(JSON.stringify(body)), {
    persistent: true,
    contentType: 'application/json',
    messageId,
    headers: {
      'x-attempt': 4,
      'x-failure-reason': 'database unavailable',
      'x-failed-at': '2026-12-12T10:00:00.000Z',
      'x-failed-service': 'inventory-service',
      'x-original-queue': work,
      'x-routing-key': 'inventory.release',
      ...over.headers,
    },
  });
  await rabbit.channel.checkQueue(dlq); // the broker has it before we go on
  return { messageId, body };
}

const list = async (query = '') => deadLettersResponseSchema.parse((await app.inject({ method: 'GET', url: `/dead-letters${query}` })).json()).deadLetters;
const find = (all: DeadLetter[], id: string) => all.find((d) => d.id === id);
const depth = async (queue: string) => (await rabbit.channel.checkQueue(queue)).messageCount;
const replay = (queue: string, id: string, headers: Record<string, string> = OPERATOR) =>
  app.inject({ method: 'POST', url: `/dead-letters/${encodeURIComponent(queue)}/${encodeURIComponent(id)}/replay`, headers });
const discard = (queue: string, id: string, headers: Record<string, string> = OPERATOR) =>
  app.inject({ method: 'DELETE', url: `/dead-letters/${encodeURIComponent(queue)}/${encodeURIComponent(id)}`, headers });
const audit = async () => auditResponseSchema.parse((await app.inject({ method: 'GET', url: '/audit' })).json()).entries;

/** A job in a failed set, as a worker that always fails leaves it. */
async function failedJob(queue: Queue, name: string, data: object, jobId: string) {
  const worker = new Worker(
    queue.name,
    async () => {
      throw new Error('smtp unreachable');
    },
    { connection: bull, prefix: bullPrefix },
  );
  await queue.add(name, data, { jobId, attempts: 1 });
  await waitFor(async () => (await (await queue.getJob(jobId))?.isFailed()) === true, 5000, 25);
  await worker.close();
}

/** Take the next message off a queue, as the original consumer would. */
async function takeFrom(queue: string) {
  return waitFor(async () => {
    const m = await rabbit.channel.get(queue, { noAck: true });
    return m || undefined;
  }, 5000, 20);
}

// ------------------------------------------------------------------- listing

describe('listing dead letters', () => {
  it('shows every DLQ message with its id, routing key, attempt count, failure reason, failed-at, service and payload', async () => {
    const a = await park(inventoryDlq);
    const b = await park(paymentDlq, { headers: { 'x-attempt': 1, 'x-failure-reason': 'unknown message type "ShipPayment"', 'x-failed-service': 'payment-service', 'x-routing-key': 'payment.charge' }, body: { type: 'ChargePayment' } });
    const c = await park(repliesDlq, { headers: { 'x-failed-service': 'order-service', 'x-routing-key': 'inventory.reserved' } });

    const all = await list();
    expect(find(all, a.messageId)).toEqual({
      source: 'rabbitmq',
      queue: inventoryDlq,
      id: a.messageId,
      routingKey: 'inventory.release',
      attempts: 4,
      failureReason: 'database unavailable',
      failedAt: '2026-12-12T10:00:00.000Z',
      failedService: 'inventory-service',
      replayCount: 0,
      payload: a.body,
    });
    expect(find(all, b.messageId)).toMatchObject({ queue: paymentDlq, routingKey: 'payment.charge', attempts: 1, failedService: 'payment-service', failureReason: 'unknown message type "ShipPayment"' });
    expect(find(all, c.messageId)).toMatchObject({ queue: repliesDlq, routingKey: 'inventory.reserved', failedService: 'order-service' });

    await discard(inventoryDlq, a.messageId);
    await discard(paymentDlq, b.messageId);
    await discard(repliesDlq, c.messageId);
  });

  it('shows a failed BullMQ job with its id, name, attempts, reason, time, service and data', async () => {
    const data = { to: 'ada@customers.example.test', template: 'order-confirmed', orderId: randomUUID(), params: {} };
    const jobId = randomUUID();
    await failedJob(sendEmail, 'send-email', data, jobId);

    const item = find(await list(), jobId);
    expect(item).toMatchObject({
      source: 'bullmq',
      queue: 'send-email',
      id: jobId,
      routingKey: 'send-email',
      attempts: 1,
      failureReason: 'smtp unreachable',
      failedService: 'notification-service',
      replayCount: 0,
      payload: data,
    });
    expect(Date.parse(item!.failedAt!)).not.toBeNaN();
    await discard('send-email', jobId);
  });

  it('can be narrowed to one queue, and does not take anything off it', async () => {
    const a = await park(inventoryDlq);
    const b = await park(paymentDlq);
    const only = await list(`?queue=${encodeURIComponent(paymentDlq)}`);
    expect(find(only, b.messageId)).toBeDefined();
    expect(find(only, a.messageId)).toBeUndefined();

    const before = await depth(inventoryDlq);
    await list();
    await list();
    expect(await depth(inventoryDlq)).toBe(before); // listing is looking, not taking

    await discard(inventoryDlq, a.messageId);
    await discard(paymentDlq, b.messageId);
  });

  it('finds a message that has no message id of its own by the id inside its body', async () => {
    const id = randomUUID();
    rabbit.channel.sendToQueue(inventoryDlq, Buffer.from(JSON.stringify({ messageId: id, type: 'ShipStock' })), { persistent: true, headers: { 'x-failure-reason': 'unknown message type "ShipStock"' } });
    await rabbit.channel.checkQueue(inventoryDlq);
    expect(find(await list(), id)).toMatchObject({ queue: inventoryDlq, id, attempts: 0, routingKey: null });
    await discard(inventoryDlq, id);
  });
});

// ------------------------------------------------------------------- replay

describe('replaying a RabbitMQ dead letter', () => {
  it('puts it back on its original queue with the replay count one higher and a fresh run of retries', async () => {
    const p = await park(inventoryDlq);
    const res = await replay(inventoryDlq, p.messageId);
    expect(res.statusCode).toBe(200);
    expect(replayResponseSchema.parse(res.json())).toMatchObject({ replayed: 1, refused: 0, results: [{ queue: inventoryDlq, id: p.messageId, outcome: 'replayed', replayCount: 1 }] });

    const back = await takeFrom(topo.queues.inventoryCommands);
    expect(JSON.parse(back.content.toString())).toEqual(p.body); // the message itself is untouched
    expect(back.properties.messageId).toBe(p.messageId); // so the inbox of its consumer still recognises it
    expect(back.properties.headers).toMatchObject({ 'x-replay-count': 1, 'x-replayed-by': 'op-ada', 'x-routing-key': 'inventory.release' });
    expect(back.properties.headers).not.toHaveProperty('x-attempt'); // a fresh run of retry tiers
    expect(back.properties.headers).not.toHaveProperty('x-failure-reason');
    expect(find(await list(), p.messageId)).toBeUndefined();
  });

  it('carries the replay count through failures: replayed twice, it is at 2', async () => {
    const p = await park(inventoryDlq, { headers: { 'x-replay-count': 1 } });
    expect(find(await list(), p.messageId)!.replayCount).toBe(1);
    await replay(inventoryDlq, p.messageId);
    const back = await takeFrom(topo.queues.inventoryCommands);
    expect(back.properties.headers).toMatchObject({ 'x-replay-count': 2 });
  });

  it(`refuses a replay beyond ${MAX_REPLAYS}, leaving the message where it is`, async () => {
    const atCap = await park(inventoryDlq, { headers: { 'x-replay-count': MAX_REPLAYS } });
    const res = await replay(inventoryDlq, atCap.messageId);
    expect(res.statusCode).toBe(409);
    expect(replayResponseSchema.parse(res.json()).results[0]).toMatchObject({ outcome: 'refused', replayCount: MAX_REPLAYS });
    expect(find(await list(), atCap.messageId)).toBeDefined();
    expect(await depth(topo.queues.inventoryCommands)).toBe(0);

    const last = await park(inventoryDlq, { headers: { 'x-replay-count': MAX_REPLAYS - 1 } });
    expect((await replay(inventoryDlq, last.messageId)).statusCode).toBe(200); // the 5th is allowed
    await takeFrom(topo.queues.inventoryCommands);
    await discard(inventoryDlq, atCap.messageId);
  });

  it('answers 404 for a message that is not there, and 400 without an operator', async () => {
    expect((await replay(inventoryDlq, randomUUID())).statusCode).toBe(404);
    const unknown = await replay('no.such.dlq', randomUUID());
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toBe('unknown_queue');
    const p = await park(inventoryDlq);
    const res = await replay(inventoryDlq, p.messageId, {});
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('operator_required');
    expect(find(await list(), p.messageId)).toBeDefined(); // nothing happened
    await discard(inventoryDlq, p.messageId);
  });

  it('replays everything in one go, refusing what is at the cap, and can be narrowed to one queue', async () => {
    const one = await park(inventoryDlq);
    const two = await park(inventoryDlq);
    const capped = await park(inventoryDlq, { headers: { 'x-replay-count': MAX_REPLAYS } });
    const other = await park(paymentDlq);

    const narrow = await app.inject({ method: 'POST', url: `/dead-letters/replay?queue=${encodeURIComponent(paymentDlq)}`, headers: OPERATOR });
    expect(replayResponseSchema.parse(narrow.json())).toMatchObject({ replayed: 1, refused: 0 });
    await takeFrom(topo.queues.paymentCommands);

    const res = await app.inject({ method: 'POST', url: '/dead-letters/replay', headers: OPERATOR });
    expect(res.statusCode).toBe(200);
    const body = replayResponseSchema.parse(res.json());
    expect(body.results.find((r) => r.id === one.messageId)).toMatchObject({ outcome: 'replayed', replayCount: 1 });
    expect(body.results.find((r) => r.id === two.messageId)).toMatchObject({ outcome: 'replayed' });
    expect(body.results.find((r) => r.id === capped.messageId)).toMatchObject({ outcome: 'refused', replayCount: MAX_REPLAYS });
    expect(body.refused).toBeGreaterThanOrEqual(1);
    expect(await depth(topo.queues.inventoryCommands)).toBe(2);
    expect(find(await list(), capped.messageId)).toBeDefined(); // refused, so still parked
    expect(find(await list(), other.messageId)).toBeUndefined();

    await takeFrom(topo.queues.inventoryCommands);
    await takeFrom(topo.queues.inventoryCommands);
    await discard(inventoryDlq, capped.messageId);
  });

  it('records each replay in the audit log with the operator', async () => {
    const p = await park(inventoryDlq);
    await replay(inventoryDlq, p.messageId, { [OPERATOR_HEADER]: 'op-grace' });
    await takeFrom(topo.queues.inventoryCommands);
    const entry = (await audit()).find((e) => e.id === p.messageId);
    expect(entry).toMatchObject({ action: 'replay', source: 'rabbitmq', queue: inventoryDlq, operator: { kind: 'operator', id: 'op-grace' }, failureReason: 'database unavailable' });
    expect(Date.parse(entry!.at)).not.toBeNaN();
  });
});

// ------------------------------------------------------------- BullMQ jobs

describe('failed BullMQ jobs', () => {
  it.each(['payment-deadline', 'reservation-deadline'])('are retried through BullMQ, and run again by the queue worker: %s', async (name) => {
    const queue = name === 'payment-deadline' ? deadline : reservation;
    const jobId = randomUUID();
    const data = { orderId: randomUUID() };
    await failedJob(queue, name, data, jobId);
    expect(find(await list(), jobId)).toMatchObject({ source: 'bullmq', queue: name, failedService: 'order-service' });

    const handled: string[] = [];
    const worker = new Worker(
      name,
      async (job) => {
        handled.push(job.id as string);
      },
      { connection: bull, prefix: bullPrefix },
    );
    try {
      const res = await replay(name, jobId);
      expect(res.statusCode).toBe(200);
      expect(replayResponseSchema.parse(res.json()).results[0]).toMatchObject({ queue: name, id: jobId, outcome: 'replayed', replayCount: 1 });
      await waitFor(async () => handled.includes(jobId));
      await waitFor(async () => (await (await queue.getJob(jobId))?.isCompleted()) === true);
      expect(find(await list(), jobId)).toBeUndefined();
    } finally {
      await worker.close();
    }
  });

  it(`are refused after ${MAX_REPLAYS} replays, like messages`, async () => {
    const jobId = randomUUID();
    await failedJob(sendEmail, 'send-email', { n: 1 }, jobId);
    for (let i = 1; i <= MAX_REPLAYS; i++) {
      const res = await replay('send-email', jobId);
      expect(res.statusCode).toBe(200);
      expect(replayResponseSchema.parse(res.json()).results[0]!.replayCount).toBe(i);
      // it fails again: a worker that never succeeds puts it back in the failed set
      await failedAgain(sendEmail, jobId);
    }
    const refused = await replay('send-email', jobId);
    expect(refused.statusCode).toBe(409);
    expect(replayResponseSchema.parse(refused.json()).results[0]).toMatchObject({ outcome: 'refused', replayCount: MAX_REPLAYS });
    expect(find(await list(), jobId)).toMatchObject({ replayCount: MAX_REPLAYS });
    await discard('send-email', jobId);
  });

  it('are replayed with everything else by "replay all"', async () => {
    const jobId = randomUUID();
    await failedJob(sendEmail, 'send-email', { n: 2 }, jobId);
    const res = await app.inject({ method: 'POST', url: '/dead-letters/replay?queue=send-email', headers: OPERATOR });
    expect(replayResponseSchema.parse(res.json())).toMatchObject({ replayed: 1 });
    await failedAgain(sendEmail, jobId);
    await discard('send-email', jobId);
  });
});

/** Run the job once more with a worker that fails it again. */
async function failedAgain(queue: Queue, jobId: string) {
  const worker = new Worker(
    queue.name,
    async () => {
      throw new Error('smtp unreachable');
    },
    { connection: bull, prefix: bullPrefix },
  );
  try {
    await waitFor(async () => (await (await queue.getJob(jobId))?.isFailed()) === true, 5000, 25);
  } finally {
    await worker.close();
  }
}

// ------------------------------------------------------------------ discard

describe('discarding a dead letter', () => {
  it('removes a RabbitMQ message and records who did it', async () => {
    const p = await park(inventoryDlq, { headers: { 'x-failure-reason': 'unknown message type "ShipStock"' } });
    const res = await discard(inventoryDlq, p.messageId, { [OPERATOR_HEADER]: 'op-grace' });
    expect(res.statusCode).toBe(204);
    expect(find(await list(), p.messageId)).toBeUndefined();
    expect(await depth(topo.queues.inventoryCommands)).toBe(0); // discarded, not replayed

    const entry = (await audit()).find((e) => e.id === p.messageId);
    expect(entry).toMatchObject({
      action: 'discard',
      source: 'rabbitmq',
      queue: inventoryDlq,
      operator: { kind: 'operator', id: 'op-grace' },
      failureReason: 'unknown message type "ShipStock"',
    });
  });

  it('removes a failed job and records who did it', async () => {
    const jobId = randomUUID();
    await failedJob(sendEmail, 'send-email', { n: 3 }, jobId);
    await replay('send-email', jobId);
    await failedAgain(sendEmail, jobId); // replayed once, so a count is kept for it
    expect((await discard('send-email', jobId)).statusCode).toBe(204);
    expect(await sendEmail.getJob(jobId)).toBeUndefined();
    expect(await rd.redis.hexists(`${bullPrefix}:replays`, `send-email:${jobId}`)).toBe(0); // a reused job id starts from zero
    expect((await audit()).find((e) => e.id === jobId)).toMatchObject({ action: 'discard', source: 'bullmq', queue: 'send-email', operator: { id: 'op-ada' }, failureReason: 'smtp unreachable' });
  });

  it('needs an operator, and leaves the message alone without one', async () => {
    const p = await park(inventoryDlq);
    const res = await discard(inventoryDlq, p.messageId, {});
    expect(res.statusCode).toBe(400);
    expect(find(await list(), p.messageId)).toBeDefined();
    expect((await audit()).find((e) => e.id === p.messageId)).toBeUndefined();
    await discard(inventoryDlq, p.messageId);
  });

  it('answers 404 for something that is not there, and writes no audit entry for it', async () => {
    const id = randomUUID();
    expect((await discard(inventoryDlq, id)).statusCode).toBe(404);
    expect((await discard('send-email', id)).statusCode).toBe(404);
    expect((await audit()).find((e) => e.id === id)).toBeUndefined();
  });
});

// -------------------------------------------------------------------- stats

describe('stats', () => {
  it('reports the depth of every queue, its retry tiers and DLQs, the BullMQ counts, and how many dead letters there are', async () => {
    const before = statsResponseSchema.parse((await app.inject({ method: 'GET', url: '/stats' })).json());
    const p = await park(inventoryDlq);
    const jobId = randomUUID();
    await failedJob(sendEmail, 'send-email', { n: 4 }, jobId);

    const stats = statsResponseSchema.parse((await app.inject({ method: 'GET', url: '/stats' })).json());
    const dlq = stats.rabbitmq.find((q) => q.name === inventoryDlq);
    expect(dlq).toMatchObject({ kind: 'dlq' });
    expect(dlq!.depth).toBe(before.rabbitmq.find((q) => q.name === inventoryDlq)!.depth + 1);
    expect(stats.rabbitmq.find((q) => q.name === topo.queues.inventoryCommands)).toMatchObject({ kind: 'work', depth: 0 });
    for (const tier of [1, 2, 3]) expect(stats.rabbitmq.find((q) => q.name === retryQueueName(topo.queues.inventoryCommands, tier))).toMatchObject({ kind: 'retry' });
    expect(stats.rabbitmq).toHaveLength(3 * (1 + 3 + 1)); // three work queues, each with 3 retry tiers and a DLQ
    expect(stats.bullmq.map((q) => q.name).sort()).toEqual(['payment-deadline', 'reservation-deadline', 'send-email']);
    expect(stats.bullmq.find((q) => q.name === 'send-email')!.failed).toBe(before.bullmq.find((q) => q.name === 'send-email')!.failed + 1);
    expect(stats.deadLetters).toBe(before.deadLetters + 2);

    await discard(inventoryDlq, p.messageId);
    await discard('send-email', jobId);
  });
});

// ---------------------------------------------- a stuck order, end to end

describe('replaying a dead-lettered compensation', () => {
  it('lets a stuck order finish: the consumer fails it into the DLQ, the cause is fixed, the replay is handled', async () => {
    let fixed = false;
    const handled: string[] = [];
    const attempts: number[] = [];
    const consumer = await consumeQueue({
      channel: rabbit.channel,
      queue: topo.queues.inventoryCommands,
      service: 'inventory-service',
      retryDelaysMs: topo.spec.retryDelaysMs,
      handler: async (raw, info) => {
        attempts.push(info.attempt);
        if (!fixed) throw new Error('inventory database is down');
        handled.push((raw as { messageId: string }).messageId);
      },
    });
    try {
      const release = { messageId: randomUUID(), type: 'ReleaseStock', orderId: randomUUID() };
      await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.release', release);
      await waitFor(async () => find(await list(), release.messageId), 5000, 20); // parked in the DLQ, where the operator finds it
      expect(attempts).toEqual([0, 1, 2, 3]); // 1 delivery + 3 retries, then the DLQ
      const parked = find(await list(), release.messageId)!;
      expect(parked).toMatchObject({ queue: inventoryDlq, routingKey: 'inventory.release', attempts: 4, failureReason: 'inventory database is down', failedService: 'inventory-service' });

      fixed = true; // the operator fixes the cause, then replays
      const res = await replay(inventoryDlq, release.messageId);
      expect(res.statusCode).toBe(200);
      await waitFor(async () => handled.includes(release.messageId));
      expect(attempts.at(-1)).toBe(0); // a fresh run: no retry tier was used
      expect(find(await list(), release.messageId)).toBeUndefined();
      expect(await depth(inventoryDlq)).toBe(0);
    } finally {
      await consumer.stop();
    }
  });
});

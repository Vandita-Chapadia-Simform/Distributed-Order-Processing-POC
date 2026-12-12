import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { testPrefix, testUrls, waitFor } from '@dop/testing';
import type { ConfirmChannel, GetMessage } from 'amqplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  connectRabbit,
  consumeQueue,
  DEFAULT_RETRY_DELAYS_MS,
  NonRetryableError,
  declareTopology,
  deleteTopology,
  deadLetterQueueName,
  parseRetryDelays,
  publishMessage,
  retryQueueName,
  systemTopology,
  type Rabbit,
} from './index';

const DELAYS = [40, 80, 120];
let rabbit: Rabbit;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: DELAYS });
const work = topo.queues.inventoryCommands;
const msg = () => ({ messageId: randomUUID(), type: 'ReserveStock', n: 1 });

beforeAll(async () => {
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
});
afterAll(async () => {
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
});

async function drain(queue: string): Promise<GetMessage[]> {
  const out: GetMessage[] = [];
  for (;;) {
    const m = await rabbit.channel.get(queue, { noAck: true });
    if (!m) return out;
    out.push(m);
  }
}

/** The connection under a Rabbit, to simulate the broker or network dropping it. */
const connectionOf = (r: Rabbit) =>
  (r.channel as unknown as { connection: EventEmitter & { close(): Promise<void> } }).connection;

describe('connectRabbit', () => {
  it('reports a connection that closes without being asked, exactly once', async () => {
    const lost: Error[] = [];
    const r = await connectRabbit(testUrls.rabbit, { onLost: (e) => lost.push(e) });
    await connectionOf(r).close();
    await waitFor(async () => lost.length > 0);
    expect(lost).toHaveLength(1);
    expect(lost[0]).toBeInstanceOf(Error);
  });

  it('turns a connection error into a report instead of an unhandled error', async () => {
    const lost: Error[] = [];
    const r = await connectRabbit(testUrls.rabbit, { onLost: (e) => lost.push(e) });
    connectionOf(r).emit('error', new Error('socket reset'));
    expect(lost.map((e) => e.message)).toEqual(['socket reset']);
    await r.close();
    expect(lost).toHaveLength(1);
  });

  it('does not report its own close()', async () => {
    const lost: Error[] = [];
    const r = await connectRabbit(testUrls.rabbit, { onLost: (e) => lost.push(e) });
    await r.close();
    expect(lost).toEqual([]);
  });
});

describe('retry delays', () => {
  it('defaults to 2s, 10s, 30s and reads a comma-separated override', () => {
    expect(DEFAULT_RETRY_DELAYS_MS).toEqual([2000, 10_000, 30_000]);
    expect(parseRetryDelays(undefined)).toEqual([2000, 10_000, 30_000]);
    expect(parseRetryDelays('5000, 30000,120000')).toEqual([5000, 30_000, 120_000]);
  });

  it('rejects anything that is not a list of positive integers', () => {
    for (const bad of ['abc', '1000,-5', '0', '1.5,2']) expect(() => parseRetryDelays(bad)).toThrow(/Invalid retry delays/);
  });
});

describe('declareTopology', () => {
  it('declares exchanges, work queues, retry tiers and a DLQ that route messages', async () => {
    for (const tier of [1, 2, 3]) await rabbit.channel.checkQueue(retryQueueName(work, tier));
    await rabbit.channel.checkQueue(deadLetterQueueName(work));
    await rabbit.channel.checkQueue(topo.queues.orderReplies);

    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.reserve', msg());
    await publishMessage(rabbit.channel, topo.exchanges.replies, 'inventory.reserved', msg());
    await waitFor(async () => (await rabbit.channel.checkQueue(work)).messageCount === 1);
    await waitFor(async () => (await rabbit.channel.checkQueue(topo.queues.orderReplies)).messageCount === 1);
    await drain(work);
    await drain(topo.queues.orderReplies);
  });

  it('routes each service its own commands: payment.* to payment.commands, inventory.* to inventory.commands', async () => {
    const payment = topo.queues.paymentCommands;
    for (const tier of [1, 2, 3]) await rabbit.channel.checkQueue(retryQueueName(payment, tier));
    await rabbit.channel.checkQueue(deadLetterQueueName(payment));

    await publishMessage(rabbit.channel, topo.exchanges.commands, 'payment.charge', msg());
    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.commit', msg());
    await publishMessage(rabbit.channel, topo.exchanges.replies, 'payment.succeeded', msg());
    await waitFor(async () => (await rabbit.channel.checkQueue(payment)).messageCount === 1);
    await waitFor(async () => (await rabbit.channel.checkQueue(work)).messageCount === 1);
    await waitFor(async () => (await rabbit.channel.checkQueue(topo.queues.orderReplies)).messageCount === 1);
    await drain(payment);
    await drain(work);
    await drain(topo.queues.orderReplies);
  });

  it('is idempotent: declaring twice changes nothing', async () => {
    await declareTopology(rabbit.channel, topo.spec);
    await declareTopology(rabbit.channel, topo.spec);
  });

  it('sends a retry-tier message back to the work queue after that tier delay', async () => {
    const started = Date.now();
    rabbit.channel.sendToQueue(retryQueueName(work, 2), Buffer.from(JSON.stringify(msg())), { persistent: true });
    await waitFor(async () => (await rabbit.channel.checkQueue(work)).messageCount === 1, 3000, 10);
    expect(Date.now() - started).toBeGreaterThanOrEqual(DELAYS[1]! - 10);
    await drain(work);
  });
});

describe('consumeQueue', () => {
  it('acknowledges a message once its handler succeeds', async () => {
    const seen: unknown[] = [];
    const consumer = await consumeQueue({ channel: rabbit.channel, queue: work, service: 'svc', retryDelaysMs: DELAYS, handler: async (m) => void seen.push(m) });
    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.reserve', msg());
    await waitFor(async () => seen.length === 1);
    await consumer.stop();
    expect((await rabbit.channel.checkQueue(work)).messageCount).toBe(0);
  });

  it('retries a transient failure through the tiers and then succeeds', async () => {
    const attempts: number[] = [];
    const consumer = await consumeQueue({
      channel: rabbit.channel,
      queue: work,
      service: 'svc',
      retryDelaysMs: DELAYS,
      handler: async (_m, info) => {
        attempts.push(info.attempt);
        if (info.attempt < 2) throw new Error('transient');
      },
    });
    const started = Date.now();
    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.reserve', msg());
    await waitFor(async () => attempts.length === 3, 5000, 10);
    await consumer.stop();
    expect(attempts).toEqual([0, 1, 2]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(DELAYS[0]! + DELAYS[1]! - 20);
    expect((await rabbit.channel.checkQueue(deadLetterQueueName(work))).messageCount).toBe(0);
  });

  it('dead-letters a message after 1 delivery + 3 retries, with failure headers and the original body', async () => {
    const attempts: number[] = [];
    const original = msg();
    const consumer = await consumeQueue({
      channel: rabbit.channel,
      queue: work,
      service: 'inventory-service',
      retryDelaysMs: DELAYS,
      handler: async (_m, info) => {
        attempts.push(info.attempt);
        throw new Error('db is down');
      },
    });
    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.reserve', original);
    await waitFor(async () => (await rabbit.channel.checkQueue(deadLetterQueueName(work))).messageCount === 1, 5000, 10);
    await consumer.stop();

    expect(attempts).toEqual([0, 1, 2, 3]);
    const [dead] = await drain(deadLetterQueueName(work));
    expect(JSON.parse(dead!.content.toString())).toEqual(original);
    expect(dead!.properties.headers).toMatchObject({
      'x-attempt': 4,
      'x-routing-key': 'inventory.reserve', // the key it was first published with, kept through every retry
      'x-failure-reason': 'db is down',
      'x-failed-service': 'inventory-service',
      'x-original-queue': work,
    });
    expect(Date.parse(dead!.properties.headers!['x-failed-at'])).not.toBeNaN();
    expect((await rabbit.channel.checkQueue(work)).messageCount).toBe(0);
  });

  it('waits for an in-flight handler to finish before stop() resolves', async () => {
    let started = false;
    let finished = false;
    const consumer = await consumeQueue({
      channel: rabbit.channel,
      queue: work,
      service: 'svc',
      retryDelaysMs: DELAYS,
      handler: async () => {
        started = true;
        await new Promise((r) => setTimeout(r, 200));
        finished = true;
      },
    });
    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.reserve', msg());
    await waitFor(async () => started, 2000, 5);
    await consumer.stop();
    expect(finished).toBe(true);
    expect((await rabbit.channel.checkQueue(work)).messageCount).toBe(0);
  });

  it('does not reroute a message whose handler succeeded when the ack itself fails; the broker redelivers it', async () => {
    let ackFailures = 0;
    const flaky = new Proxy(rabbit.channel, {
      get(target, prop) {
        if (prop === 'ack') {
          return (m: unknown) => {
            if (ackFailures++ === 0) throw new Error('channel closed');
            return (target.ack as (x: unknown) => void)(m);
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as ConfirmChannel;
    const attempts: number[] = [];
    const errors: unknown[] = [];
    const consumer = await consumeQueue({
      channel: flaky,
      queue: work,
      service: 'svc',
      retryDelaysMs: DELAYS,
      redeliveryDelayMs: 20,
      onError: (e) => errors.push(e),
      handler: async (_m, info) => void attempts.push(info.attempt),
    });
    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.reserve', msg());
    await waitFor(async () => attempts.length === 2, 3000, 10);
    await consumer.stop();
    expect(attempts).toEqual([0, 0]); // redelivered as a fresh attempt, never sent to a retry tier
    expect(errors).toHaveLength(1);
    for (const tier of [1, 2, 3]) expect((await rabbit.channel.checkQueue(retryQueueName(work, tier))).messageCount).toBe(0);
    expect((await rabbit.channel.checkQueue(work)).messageCount).toBe(0);
  });

  it('tells the caller when the broker cancels the consumer, for example because the queue was deleted', async () => {
    const other = systemTopology({ prefix: testPrefix(), retryDelaysMs: DELAYS });
    const queue = other.queues.inventoryCommands;
    await declareTopology(rabbit.channel, other.spec);
    let cancelled = 0;
    await consumeQueue({
      channel: rabbit.channel,
      queue,
      service: 'svc',
      retryDelaysMs: DELAYS,
      handler: async () => undefined,
      onCancel: () => void cancelled++,
    });
    const admin = await connectRabbit(testUrls.rabbit);
    await admin.channel.deleteQueue(queue);
    await admin.close();
    await waitFor(async () => cancelled > 0);
    expect(cancelled).toBe(1);
    await deleteTopology(rabbit.channel, other.spec);
  });

  it('sends an unparseable body straight to the DLQ: the handler never sees it and no retry tier holds it', async () => {
    let calls = 0;
    const consumer = await consumeQueue({
      channel: rabbit.channel,
      queue: work,
      service: 'svc',
      retryDelaysMs: [10, 10, 10],
      handler: async () => {
        calls++;
      },
    });
    rabbit.channel.sendToQueue(work, Buffer.from('{not json'), { persistent: true });
    await waitFor(async () => (await rabbit.channel.checkQueue(deadLetterQueueName(work))).messageCount === 1, 5000, 10);
    await consumer.stop();

    expect(calls).toBe(0);
    for (let tier = 1; tier <= 3; tier++) expect((await rabbit.channel.checkQueue(retryQueueName(work, tier))).messageCount).toBe(0);
    const [dead] = await drain(deadLetterQueueName(work));
    expect(dead!.properties.headers).toMatchObject({ 'x-attempt': 1, 'x-failed-service': 'svc', 'x-original-queue': work });
    expect(dead!.properties.headers!['x-failure-reason']).toMatch(/JSON/);
  });

  it('sends a message the handler calls non-retryable straight to the DLQ, once, with the reason and an attempt count', async () => {
    const attempts: number[] = [];
    const original = msg();
    const consumer = await consumeQueue({
      channel: rabbit.channel,
      queue: work,
      service: 'inventory-service',
      retryDelaysMs: DELAYS,
      handler: async (_m, info) => {
        attempts.push(info.attempt);
        throw new NonRetryableError('unknown message type "ShipStock"');
      },
    });
    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.reserve', original);
    await waitFor(async () => (await rabbit.channel.checkQueue(deadLetterQueueName(work))).messageCount === 1, 5000, 10);
    await new Promise((r) => setTimeout(r, DELAYS[0]! * 3)); // longer than a retry tier: a retry copy would have arrived by now
    await consumer.stop();

    expect(attempts).toEqual([0]);
    const [dead] = await drain(deadLetterQueueName(work));
    expect(JSON.parse(dead!.content.toString())).toEqual(original);
    expect(dead!.properties.headers).toMatchObject({
      'x-attempt': 1,
      'x-failure-reason': 'unknown message type "ShipStock"',
      'x-failed-service': 'inventory-service',
      'x-original-queue': work,
    });
    expect(Date.parse(dead!.properties.headers!['x-failed-at'])).not.toBeNaN();
    expect((await rabbit.channel.checkQueue(work)).messageCount).toBe(0);
  });

  it('keeps the attempt count of a message that fails for good after some retries', async () => {
    const attempts: number[] = [];
    const consumer = await consumeQueue({
      channel: rabbit.channel,
      queue: work,
      service: 'svc',
      retryDelaysMs: DELAYS,
      handler: async (_m, info) => {
        attempts.push(info.attempt);
        throw info.attempt < 2 ? new Error('transient') : new NonRetryableError('cannot be fixed by waiting');
      },
    });
    await publishMessage(rabbit.channel, topo.exchanges.commands, 'inventory.reserve', msg());
    await waitFor(async () => (await rabbit.channel.checkQueue(deadLetterQueueName(work))).messageCount === 1, 5000, 10);
    await consumer.stop();

    expect(attempts).toEqual([0, 1, 2]);
    const [dead] = await drain(deadLetterQueueName(work));
    expect(dead!.properties.headers).toMatchObject({ 'x-attempt': 3, 'x-failure-reason': 'cannot be fixed by waiting' });
  });
});

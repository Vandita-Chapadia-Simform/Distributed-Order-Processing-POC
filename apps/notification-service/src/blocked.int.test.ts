import { randomUUID } from 'node:crypto';
import type { SendEmailJob } from '@dop/contracts';
import { listDeadLetters, publishEvent, requestDiscard, requestReplay, UnreadableEvent } from '@dop/streams';
import { createTestApp, createTestDb, createTestRedis, testMailpit, testUrls, waitFor, type TestApp, type TestDb, type TestRedis } from '@dop/testing';
import type { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { createEmailQueue, createMailer, startEmailWorker } from './email';
import { orderEvent, orderPlaced } from './fixtures';
import { notificationMigrations } from './migrations';
import { handleEvent, startNotifier, type RunningNotifier } from './notifier';
import { recipientFor } from './templates';

let db: TestDb;
let rd: TestRedis;
let bull: Redis;
let queue: Queue<SendEmailJob>;
let worker: Worker<SendEmailJob>;
let notifier: RunningNotifier;
let app: TestApp;
/** Events the consumer cannot read, until they are taken out: how these tests break and fix the code. */
const unreadable = new Set<string>();
const prefix = `bull.${randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  db = await createTestDb(testUrls.notifications, notificationMigrations());
  rd = createTestRedis();
  bull = new Redis(testUrls.redis, { maxRetriesPerRequest: null });
  queue = createEmailQueue({ connection: bull, prefix, backoffMs: 20 });
  worker = startEmailWorker({ connection: bull, prefix, pool: db.pool, send: createMailer({ host: testMailpit.smtpHost, port: testMailpit.smtpPort }) });
  notifier = await startNotifier({
    pool: db.pool,
    queue,
    redis: rd.connect(),
    stream: rd.stream,
    group: 'notifications',
    consumer: 't',
    blockMs: 50,
    retryDelayMs: 20,
    handle: async (pool, jobs, event) => {
      if (unreadable.has(event.eventId)) throw new UnreadableEvent('cannot read this yet');
      return handleEvent(pool, jobs, event);
    },
  });
  app = await createTestApp(buildApp({ serviceName: 'notification-service', pool: db.pool, notifier }));
});
afterAll(async () => {
  await notifier.stop();
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  bull.disconnect();
  await app.close();
  await rd.drop();
  await db.drop();
});

const target = () => ({ stream: rd.stream, group: 'notifications' });
const publish = (e: Parameters<typeof publishEvent>[2]) => publishEvent(rd.redis, rd.stream, e);
const letterOf = (orderId: string) => waitFor(async () => (await listDeadLetters(rd.redis, target())).find((d) => d.streamId === orderId));
const customer = () => `cust-${randomUUID().slice(0, 8)}`;
async function mailCount(customerId: string): Promise<number> {
  const res = await fetch(`${testMailpit.api}/api/v1/search?query=${encodeURIComponent(`to:${recipientFor(customerId)}`)}`);
  return ((await res.json()) as { messages: unknown[] }).messages.length;
}
const emailsOf = async (orderId: string) => (await app.inject({ method: 'GET', url: `/orders/${orderId}/emails` })).json().emails as { template: string; status: string }[] | undefined;
/** Prove the consumer got past everything published so far: another Order's email arrives. */
async function otherOrderIsMailed() {
  const [id, who] = [randomUUID(), customer()];
  await publish(orderPlaced(id, who));
  await publish(orderEvent('OrderConfirmed', id, 2, { total: 1 }));
  await waitFor(async () => (await mailCount(who)) === 1);
}

describe('an event notification-service cannot read', () => {
  it('leaves the emails of other Orders going out, and is a Dead letter of its group', async () => {
    const id = randomUUID();
    await publish({ ...orderPlaced(id, customer()), schemaVersion: 2 } as Parameters<typeof publish>[0]);
    await otherOrderIsMailed();
    expect(await letterOf(id)).toMatchObject({ type: 'OrderPlaced', failureReason: 'unsupported schemaVersion 2', failedService: 'notification-service' });
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('includes one whose payload does not fit its type', async () => {
    const [id, who] = [randomUUID(), customer()];
    await publish(orderPlaced(id, who));
    await publish(orderEvent('OrderConfirmed', id, 2, { total: 'a lot' }));
    expect((await letterOf(id)).failureReason).toMatch(/total/);
    expect(await mailCount(who)).toBe(0);
  });

  it('holds back the final email, which a Replay sends late but exactly once', async () => {
    const [id, who] = [randomUUID(), customer()];
    const placed = orderPlaced(id, who);
    unreadable.add(placed.eventId);
    await publish(placed);
    await publish(orderEvent('OrderConfirmed', id, 5, { total: 5998 }));
    await otherOrderIsMailed();
    expect(await emailsOf(id)).toBeUndefined(); // not logged as skipped, which would lose it

    unreadable.clear();
    await requestReplay(rd.redis, target(), (await letterOf(id)).id, 5);
    await waitFor(async () => (await mailCount(who)) === 1);
    await otherOrderIsMailed();
    expect(await mailCount(who)).toBe(1);
    expect(await emailsOf(id)).toMatchObject([{ template: 'order-confirmed', status: 'sent' }]);
  });
});

describe('discarding a Dead letter of notification-service', () => {
  it('carries on with the later events of the Order', async () => {
    const [id, who] = [randomUUID(), customer()];
    const middle = orderEvent('PaymentFailed', id, 3, { reason: 'card_declined' });
    unreadable.add(middle.eventId);
    await publish(orderPlaced(id, who));
    await publish(middle);
    await publish(orderEvent('OrderCancelled', id, 4, { reason: 'customer_request' })); // waits behind it
    const { id: entry } = await letterOf(id);
    await otherOrderIsMailed();
    expect(await mailCount(who)).toBe(0);
    await requestDiscard(rd.redis, target(), entry);
    await waitFor(async () => (await mailCount(who)) === 1);
    expect(await emailsOf(id)).toMatchObject([{ template: 'order-cancelled' }]); // and nothing for the discarded one
    await publish(orderEvent('OrderExpired', id, 5, { reason: 'payment_timeout' })); // the Order is not frozen
    await waitFor(async () => (await mailCount(who)) === 2);
  });

  it('logs the final email as skipped when OrderPlaced was given up, because the customer was never learned', async () => {
    const id = randomUUID();
    await publish({ ...orderPlaced(id, customer()), schemaVersion: 2 } as Parameters<typeof publish>[0]);
    await publish(orderEvent('OrderConfirmed', id, 5, { total: 5998 }));
    await requestDiscard(rd.redis, target(), (await letterOf(id)).id);
    await waitFor(async () => (await emailsOf(id))?.length === 1);
    expect(await emailsOf(id)).toMatchObject([{ template: 'order-confirmed', status: 'skipped' }]);
  });
});

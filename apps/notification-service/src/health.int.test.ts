import { randomUUID } from 'node:crypto';
import { stuckHealthResponseSchema, type SendEmailJob } from '@dop/contracts';
import { publishEvent } from '@dop/streams';
import { createTestApp, createTestDb, createTestRedis, outage, testUrls, waitFor, type TestDb, type TestRedis } from '@dop/testing';
import type { Queue } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { orderEvent, orderPlaced } from './fixtures';
import { notificationMigrations } from './migrations';
import { startNotifier } from './notifier';

let db: TestDb;
let rd: TestRedis;
beforeAll(async () => {
  db = await createTestDb(testUrls.notifications, notificationMigrations());
  rd = createTestRedis();
});
afterAll(async () => {
  await rd.drop();
  await db.drop();
});

describe('the health check of notification-service', () => {
  it('answers 503 while the database is away for longer than the limit, then recovers by itself and queues each email once', async () => {
    const database = outage(db.pool);
    const jobs: string[] = [];
    const queue = { add: async (_name: string, _data: SendEmailJob, opts: { jobId: string }) => void jobs.push(opts.jobId) } as unknown as Queue<SendEmailJob>;
    const notifier = await startNotifier({ pool: database.pool, queue, redis: rd.connect(), stream: rd.stream, group: 'notifications', consumer: 't', blockMs: 50, retryDelayMs: 20, stuckAfterMs: 200 });
    const app = await createTestApp(buildApp({ serviceName: 'notification-service', notifier }));
    const health = () => app.inject({ method: 'GET', url: '/health' });
    expect((await health()).json()).toEqual({ status: 'ok', service: 'notification-service' });

    database.down = true;
    const orderId = randomUUID();
    const confirmed = orderEvent('OrderConfirmed', orderId, 2, { total: 5998 });
    await publishEvent(rd.redis, rd.stream, orderPlaced(orderId, 'ada'));
    await publishEvent(rd.redis, rd.stream, confirmed);
    const res = await waitFor(async () => {
      const r = await health();
      return r.statusCode === 503 && r;
    });
    expect(stuckHealthResponseSchema.parse(res.json())).toMatchObject({ service: 'notification-service', reason: expect.stringMatching(/^notifications: stuck on entry .*ECONNREFUSED/) });

    database.down = false;
    await waitFor(async () => jobs.length > 0);
    await waitFor(async () => (await health()).statusCode === 200);
    expect(jobs).toEqual([confirmed.eventId]);
    await app.close();
    await notifier.stop();
  });
});

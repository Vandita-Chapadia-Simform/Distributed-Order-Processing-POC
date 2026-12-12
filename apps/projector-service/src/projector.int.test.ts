import { ORDER_EVENTS_STREAM, orderSummarySchema } from '@dop/contracts';
import { publishEvent } from '@dop/streams';
import { createTestDb, createTestRedis, testUrls, waitFor, type TestDb, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { orderPlaced, orderRejected, stockReserved } from './fixtures';
import { projectorMigrations } from './migrations';
import { GapError, handleEvent, startProjector, type RunningProjector } from './projection';

let db: TestDb;
let rd: TestRedis;
let projector: RunningProjector;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  db = await createTestDb(testUrls.projections, projectorMigrations());
  rd = createTestRedis();
  app = buildApp({ serviceName: 'projector-service', pool: db.pool });
  projector = await startProjector({ pool: db.pool, redis: rd.connect(), stream: rd.stream, group: 'projector', consumer: 't1', blockMs: 100, retryDelayMs: 50 });
});
afterAll(async () => {
  await projector.stop();
  await app.close();
  await rd.drop();
  await db.drop();
});

const get = (id: string) => app.inject({ method: 'GET', url: `/orders/${id}` });
const checkpoint = async (id: string) =>
  (await db.pool.query('SELECT last_version FROM projection_checkpoint WHERE stream_id = $1', [id])).rows[0]?.last_version;

describe('GET /orders/:id', () => {
  it('answers 404 with Retry-After before the projection has caught up, then the summary', async () => {
    const event = orderPlaced();
    const early = await get(event.streamId);
    expect(early.statusCode).toBe(404);
    expect(Number(early.headers['retry-after'])).toBeGreaterThan(0);

    await publishEvent(rd.redis, rd.stream, event);
    const res = await waitFor(async () => {
      const r = await get(event.streamId);
      return r.statusCode === 200 ? r : false;
    });
    expect(orderSummarySchema.parse(res.json())).toMatchObject({
      orderId: event.streamId,
      status: 'Placed',
      customerId: 'c1',
      totalCents: 3998,
      version: 1,
    });
    expect(await checkpoint(event.streamId)).toBe(1);
  });

  it('rejects an id that is not a uuid with 400', async () => {
    expect((await get('not-a-uuid')).statusCode).toBe(400);
  });
});

describe('projection through the Redis Stream', () => {
  it('skips a duplicate delivery of the same event', async () => {
    const event = orderPlaced();
    await publishEvent(rd.redis, rd.stream, event);
    await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await checkpoint(event.streamId)) === 1);
    // the duplicate sits behind the first in the stream; wait for the group to drain it
    await waitFor(async () => {
      const pending = await rd.redis.xpending(rd.stream, 'projector');
      return pending[0] === 0;
    });
    const rows = (await db.pool.query('SELECT version FROM order_summary WHERE order_id = $1', [event.streamId])).rows;
    expect(rows).toEqual([{ version: 1 }]);
    expect(await checkpoint(event.streamId)).toBe(1);
  });
});

describe('order status through the stream', () => {
  const statusOf = async (id: string) => (await get(id)).json().status;

  it('follows an order from Placed to StockReserved', async () => {
    const placed = orderPlaced();
    await publishEvent(rd.redis, rd.stream, placed);
    await waitFor(async () => (await statusOf(placed.streamId)) === 'Placed');
    await publishEvent(rd.redis, rd.stream, stockReserved(placed.streamId));
    await waitFor(async () => (await statusOf(placed.streamId)) === 'StockReserved');
    expect((await get(placed.streamId)).json().version).toBe(2);
    expect(await checkpoint(placed.streamId)).toBe(2);
  });

  it('follows an order from Placed to Rejected', async () => {
    const placed = orderPlaced();
    await publishEvent(rd.redis, rd.stream, placed);
    await publishEvent(rd.redis, rd.stream, orderRejected(placed.streamId));
    await waitFor(async () => (await statusOf(placed.streamId)) === 'Rejected');
  });
});

describe('handleEvent', () => {
  it('reports duplicate when the version is already applied', async () => {
    const event = orderPlaced();
    expect(await handleEvent(db.pool, event)).toBe('applied');
    expect(await handleEvent(db.pool, event)).toBe('duplicate');
  });

  it('updates the read model and checkpoint in one transaction: a failure leaves neither', async () => {
    const bad = orderPlaced({ payload: { nope: true } });
    await expect(handleEvent(db.pool, bad)).rejects.toThrow();
    expect(await checkpoint(bad.streamId)).toBeUndefined();
    expect((await db.pool.query('SELECT 1 FROM order_summary WHERE order_id = $1', [bad.streamId])).rowCount).toBe(0);
  });

  it('halts on a gap in a stream instead of skipping an event', async () => {
    const gap = orderPlaced({ version: 2 });
    await expect(handleEvent(db.pool, gap)).rejects.toBeInstanceOf(GapError);
    expect(await checkpoint(gap.streamId)).toBeUndefined();
  });
});

describe('stream constant', () => {
  it('matches the name order-service publishes to', () => {
    expect(ORDER_EVENTS_STREAM).toBe('orders.events');
  });
});

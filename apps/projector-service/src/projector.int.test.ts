import { ORDER_EVENTS_STREAM, orderSummarySchema, orderTimelineSchema } from '@dop/contracts';
import { publishEvent } from '@dop/streams';
import { createTestApp, createTestDb, createTestRedis, testUrls, waitFor, type TestApp, type TestDb, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import {
  cancellationRequested,
  latePaymentIgnored,
  lateReservationIgnored,
  reservationTimedOut,
  orderConfirmed,
  orderCancelled,
  orderExpired,
  orderPlaced,
  orderRejected,
  paymentFailed,
  paymentRefunded,
  paymentSucceeded,
  paymentTimedOut,
  stockCommitted,
  stockReleased,
  stockReserved,
} from './fixtures';
import { projectorMigrations } from './migrations';
import { GapError, handleEvent, startProjector, type RunningProjector } from './projection';

let db: TestDb;
let rd: TestRedis;
let projector: RunningProjector;
let app: TestApp;

beforeAll(async () => {
  db = await createTestDb(testUrls.projections, projectorMigrations());
  rd = createTestRedis();
  app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool }));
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

describe('GET /orders/:id/timeline', () => {
  const timeline = (id: string) => app.inject({ method: 'GET', url: `/orders/${id}/timeline` });

  it('lists every event in order with who, what and when, up to Confirmed', async () => {
    const placed = orderPlaced();
    const id = placed.streamId;
    const events = [placed, stockReserved(id), paymentSucceeded(id), stockCommitted(id), orderConfirmed(id)];
    for (const event of events) await publishEvent(rd.redis, rd.stream, event);

    const res = await waitFor(async () => {
      const r = await timeline(id);
      return r.statusCode === 200 && r.json().entries.length === 5 ? r : false;
    });
    const parsed = orderTimelineSchema.parse(res.json());
    expect(parsed.orderId).toBe(id);
    expect(parsed.entries.map((e) => [e.version, e.type, e.actor.id])).toEqual([
      [1, 'OrderPlaced', 'c1'],
      [2, 'StockReserved', 'inventory-service'],
      [3, 'PaymentSucceeded', 'payment-service'],
      [4, 'StockCommitted', 'inventory-service'],
      [5, 'OrderConfirmed', 'inventory-service'],
    ]);
    expect(parsed.entries[2]).toMatchObject({ occurredAt: '2026-12-13T10:00:02.000Z', payload: events[2]!.payload });
    expect(orderSummarySchema.parse((await get(id)).json()).status).toBe('Confirmed');
  });

  it('shows a declined payment with its reason, the order releasing stock, then PaymentFailed', async () => {
    const placed = orderPlaced();
    const id = placed.streamId;
    const status = async () => (await get(id)).json().status;
    for (const event of [placed, stockReserved(id), paymentFailed(id)]) await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await status()) === 'ReleasingStock');

    await publishEvent(rd.redis, rd.stream, stockReleased(id));
    await waitFor(async () => (await status()) === 'PaymentFailed');
    const { entries } = orderTimelineSchema.parse((await timeline(id)).json());
    expect(entries.map((e) => [e.version, e.type])).toEqual([[1, 'OrderPlaced'], [2, 'StockReserved'], [3, 'PaymentFailed'], [4, 'StockReleased']]);
    expect(entries[2]).toMatchObject({ actor: { id: 'payment-service' }, payload: { reason: 'card_declined' } });
  });

  it('shows an order that timed out as Expiring, then Expired, and keeps Expired through a late payment and its refund', async () => {
    const placed = orderPlaced();
    const id = placed.streamId;
    const status = async () => (await get(id)).json().status;
    for (const event of [placed, stockReserved(id), paymentTimedOut(id)]) await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await status()) === 'Expiring');

    for (const event of [stockReleased(id, 4), orderExpired(id, 5)]) await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await status()) === 'Expired');

    for (const event of [latePaymentIgnored(id, 6), paymentRefunded(id, 7)]) await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await get(id)).json().version === 7);
    expect(await status()).toBe('Expired');

    const { entries } = orderTimelineSchema.parse((await timeline(id)).json());
    expect(entries.map((e) => [e.version, e.type])).toEqual([
      [1, 'OrderPlaced'],
      [2, 'StockReserved'],
      [3, 'PaymentTimedOut'],
      [4, 'StockReleased'],
      [5, 'OrderExpired'],
      [6, 'LatePaymentIgnored'],
      [7, 'PaymentRefunded'],
    ]);
    expect(entries[2]).toMatchObject({ actor: { id: 'payment-deadline' } });
  });

  it('shows an order whose stock was never reserved as Expired, and keeps it through a Late reservation and its release', async () => {
    const placed = orderPlaced();
    const id = placed.streamId;
    const history = [placed, reservationTimedOut(id, 2), orderExpired(id, 3), lateReservationIgnored(id, 4), stockReleased(id, 5)];
    for (const event of history) await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await get(id)).json().version === 5);
    expect((await get(id)).json().status).toBe('Expired');
    const { entries } = orderTimelineSchema.parse((await timeline(id)).json());
    expect(entries.map((e) => e.type)).toEqual(['OrderPlaced', 'ReservationTimedOut', 'OrderExpired', 'LateReservationIgnored', 'StockReleased']);
    expect(entries[1]).toMatchObject({ actor: { id: 'reservation-deadline' }, payload: { deadlineAt: '2026-12-13T10:01:00.000Z' } });
  });

  it('shows an order cancelled before its stock was answered as Cancelled, and keeps it through a Late reservation', async () => {
    const placed = orderPlaced();
    const id = placed.streamId;
    const history = [placed, cancellationRequested(id, 'Placed', 2), reservationTimedOut(id, 3), orderCancelled(id, 4), lateReservationIgnored(id, 5), stockReleased(id, 6)];
    for (const event of history) await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await get(id)).json().version === 6);
    expect((await get(id)).json().status).toBe('Cancelled');
    const { entries } = orderTimelineSchema.parse((await timeline(id)).json());
    expect(entries.map((e) => e.type)).toEqual(['OrderPlaced', 'CancellationRequested', 'ReservationTimedOut', 'OrderCancelled', 'LateReservationIgnored', 'StockReleased']);
  });

  it('shows a cancelled order as Cancelling until it is done, then Cancelled, with who asked on the timeline', async () => {
    const placed = orderPlaced();
    const id = placed.streamId;
    const status = async () => (await get(id)).json().status;
    for (const event of [placed, cancellationRequested(id, 'Placed', 2), stockReserved(id, 3)]) await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await get(id)).json().version === 3);
    expect(await status()).toBe('Cancelling');

    for (const event of [stockReleased(id, 4), orderCancelled(id, 5)]) await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await status()) === 'Cancelled');
    const { entries } = orderTimelineSchema.parse((await timeline(id)).json());
    expect(entries.map((e) => e.type)).toEqual(['OrderPlaced', 'CancellationRequested', 'StockReserved', 'StockReleased', 'OrderCancelled']);
    expect(entries[1]).toMatchObject({ actor: { kind: 'customer', id: 'cust-1' }, payload: { reason: 'customer_request', fromState: 'Placed' } });
  });

  it('answers 404 with Retry-After until the projection has caught up, and 400 for a bad id', async () => {
    const early = await timeline(orderPlaced().streamId);
    expect(early.statusCode).toBe(404);
    expect(Number(early.headers['retry-after'])).toBeGreaterThan(0);
    expect((await timeline('nope')).statusCode).toBe(400);
  });

  it('shows each event once however often it is delivered', async () => {
    const event = orderPlaced();
    await handleEvent(db.pool, event);
    await handleEvent(db.pool, event);
    expect(orderTimelineSchema.parse((await timeline(event.streamId)).json()).entries).toHaveLength(1);
  });

  it('records the timeline entry in the same transaction as the read model: a failure leaves neither', async () => {
    const bad = orderPlaced({ payload: { nope: true } });
    await expect(handleEvent(db.pool, bad)).rejects.toThrow();
    expect((await db.pool.query('SELECT 1 FROM order_timeline WHERE stream_id = $1', [bad.streamId])).rowCount).toBe(0);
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

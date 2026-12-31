import {
  cancellationRequestedEventSchema,
  cancelOrderResponseSchema,
  ORDER_EVENTS_STREAM,
  orderEventsResponseSchema,
  orderPlacedEventSchema,
  placeOrderResponseSchema,
} from '@dop/contracts';
import { withTransaction } from '@dop/db';
import { createRelay } from '@dop/outbox';
import { publishEvent } from '@dop/streams';
import { createTestApp, createTestDb, createTestRedis, testUrls, type TestApp, type TestDb, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { seedCatalogue } from './domain/catalogue';
import { appendEvents, readStream } from './eventstore';
import { orderMigrations } from './migrations';
import { createCancelOrder } from './cancel-order';
import { ConcurrencyError } from './eventstore';
import { createPlaceOrder } from './place-order';

let db: TestDb;
let rd: TestRedis;
let app: TestApp;

beforeAll(async () => {
  db = await createTestDb(testUrls.orders, orderMigrations());
  rd = createTestRedis();
  app = await createTestApp(
    buildApp({
      serviceName: 'order-service',
      placeOrder: createPlaceOrder({ pool: db.pool, catalogue: seedCatalogue }),
      cancelOrder: createCancelOrder({ pool: db.pool, catalogue: seedCatalogue }),
      readEvents: (orderId) => readStream(db.pool, orderId),
    }),
  );
});
afterAll(async () => {
  await app.close();
  await rd.drop();
  await db.drop();
});

const body = { lines: [{ sku: 'SKU-WIDGET', qty: 2 }], simulate: 'decline' };
let n = 0;
const post = (payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: '/orders',
    payload: JSON.stringify(payload),
    headers: { 'content-type': 'application/json', 'idempotency-key': `key-${++n}-${Date.now()}`, ...headers },
  });
const count = async (table: string) => Number((await db.pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);

describe('POST /orders', () => {
  it('accepts an order with 202 and an order id', async () => {
    const res = await post(body);
    expect(res.statusCode).toBe(202);
    expect(placeOrderResponseSchema.parse(res.json()).orderId).toBeTruthy();
  });

  it('rejects a missing idempotency key with 400 and creates nothing', async () => {
    const before = await count('events');
    const res = await app.inject({ method: 'POST', url: '/orders', payload: body });
    expect(res.statusCode).toBe(400);
    expect(await count('events')).toBe(before);
  });

  it.each([
    ['no lines', { lines: [], simulate: 'success' }],
    ['zero quantity', { lines: [{ sku: 'SKU-WIDGET', qty: 0 }] }],
    ['bad simulate mode', { lines: [{ sku: 'SKU-WIDGET', qty: 1 }], simulate: 'explode' }],
    ['not an object', 'nope'],
  ])('rejects invalid input (%s) with 400', async (_name, payload) => {
    expect((await post(payload)).statusCode).toBe(400);
  });

  it('rejects an unknown SKU with 422', async () => {
    const res = await post({ lines: [{ sku: 'NOPE', qty: 1 }] });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toBe('unknown_sku');
  });

  it('defaults the simulation mode to success', async () => {
    const res = await post({ lines: [{ sku: 'SKU-GADGET', qty: 1 }] });
    const [event] = await readStream(db.pool, res.json().orderId);
    expect(orderPlacedEventSchema.parse(event).payload.simulate).toBe('success');
  });

  it('returns the original order id for a repeated key and records one order', async () => {
    const headers = { 'idempotency-key': 'repeat-me' };
    const first = await post(body, headers);
    const again = await post(body, headers);
    expect(again.statusCode).toBe(202);
    expect(again.json().orderId).toBe(first.json().orderId);
    expect(await readStream(db.pool, first.json().orderId)).toHaveLength(1);
    expect(Number((await db.pool.query("SELECT count(*) FROM idempotency_keys WHERE key = 'repeat-me'")).rows[0].count)).toBe(1);
  });

  it('rejects a key reused with a different request with 422 and creates nothing', async () => {
    const headers = { 'idempotency-key': 'reused-key' };
    const first = await post(body, headers);
    const before = await count('events');
    const other = await post({ lines: [{ sku: 'SKU-GADGET', qty: 9 }], simulate: 'success' }, headers);
    expect(other.statusCode).toBe(422);
    expect(other.json().error).toBe('idempotency_key_reused');
    expect(await count('events')).toBe(before);
    expect((await post(body, headers)).json().orderId).toBe(first.json().orderId);
  });

  it('creates one order when the same key arrives concurrently', async () => {
    const headers = { 'idempotency-key': 'concurrent-key' };
    const results = await Promise.all([post(body, headers), post(body, headers), post(body, headers)]);
    expect(new Set(results.map((r) => r.json().orderId)).size).toBe(1);
    expect(await readStream(db.pool, results[0]!.json().orderId)).toHaveLength(1);
  });

  it('fixes catalogue prices in the placement event and defaults the actor to anonymous', async () => {
    const res = await post({ lines: [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }] });
    const [event] = await readStream(db.pool, res.json().orderId);
    const parsed = orderPlacedEventSchema.parse(event);
    expect(parsed.payload.lines).toEqual([
      { sku: 'SKU-WIDGET', qty: 2, unitPriceCents: seedCatalogue['SKU-WIDGET'] },
      { sku: 'SKU-GADGET', qty: 1, unitPriceCents: seedCatalogue['SKU-GADGET'] },
    ]);
    expect(parsed.payload.totalCents).toBe(2 * seedCatalogue['SKU-WIDGET']! + seedCatalogue['SKU-GADGET']!);
    expect(parsed.payload.customerId).toBe('anonymous');
    expect(parsed.actor).toEqual({ kind: 'customer', id: 'anonymous' });
    expect(parsed.version).toBe(1);
    expect(parsed.streamId).toBe(res.json().orderId);
  });

  it('records the customer named in X-Customer-Id', async () => {
    const res = await post(body, { 'x-customer-id': 'cust-42' });
    const [event] = await readStream(db.pool, res.json().orderId);
    expect(orderPlacedEventSchema.parse(event).actor).toEqual({ kind: 'customer', id: 'cust-42' });
  });
});

const RESERVATION = '22222222-2222-4222-8222-222222222222';
/** Put events on an order's stream, as the saga would have after replies. */
async function record(orderId: string, ...events: { type: string; payload: unknown }[]) {
  const version = (await readStream(db.pool, orderId)).length;
  await withTransaction(db.pool, (client) =>
    appendEvents(client, { streamId: orderId, expectedVersion: version, events, actor: { kind: 'system', id: 'test' }, correlationId: orderId, causationId: null }),
  );
}
const cancelPost = (orderId: string, payload?: unknown, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: `/orders/${orderId}/cancel`,
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
    headers: { 'content-type': 'application/json', ...headers },
  });
const types = async (orderId: string) => (await readStream(db.pool, orderId)).map((e) => e.type);

describe('POST /orders/:id/cancel', () => {
  it('accepts a cancel for a Placed order with 202, recording who asked, why and where it was', async () => {
    const { orderId } = (await post(body, { 'x-customer-id': 'cust-1' })).json();
    const res = await cancelPost(orderId, { reason: 'changed my mind' }, { 'x-customer-id': 'cust-1' });
    expect(res.statusCode).toBe(202);
    expect(cancelOrderResponseSchema.parse(res.json()).orderId).toBe(orderId);
    const event = cancellationRequestedEventSchema.parse((await readStream(db.pool, orderId))[1]);
    expect(event).toMatchObject({
      version: 2,
      actor: { kind: 'customer', id: 'cust-1' },
      payload: { reason: 'changed my mind', fromState: 'Placed' },
    });
  });

  it('defaults the reason, and the actor to the order\'s customer, when the body and header are missing', async () => {
    const { orderId } = (await post(body, { 'x-customer-id': 'cust-7' })).json();
    expect((await cancelPost(orderId)).statusCode).toBe(202);
    const event = cancellationRequestedEventSchema.parse((await readStream(db.pool, orderId))[1]);
    expect(event.actor).toEqual({ kind: 'customer', id: 'cust-7' });
    expect(event.payload.reason).toBe('customer_request');
  });

  it('writes no command: the order is still waiting for the reply to its reserve command', async () => {
    const { orderId } = (await post(body)).json();
    const before = Number((await db.pool.query("SELECT count(*) FROM outbox WHERE destination = 'rabbit'")).rows[0].count);
    await cancelPost(orderId);
    expect(Number((await db.pool.query("SELECT count(*) FROM outbox WHERE destination = 'rabbit'")).rows[0].count)).toBe(before);
  });

  it.each([
    ['StockReserved', ['reserved']],
    ['Paid', ['reserved', 'paid']],
  ] as const)('is accepted in %s', async (from, steps) => {
    const { orderId } = (await post(body)).json();
    await record(orderId, { type: 'StockReserved', payload: { reservationId: RESERVATION } });
    if (steps.includes('paid' as never)) {
      await record(orderId, { type: 'PaymentSucceeded', payload: { paymentId: RESERVATION, amount: 1 } });
    }
    expect((await cancelPost(orderId)).statusCode).toBe(202);
    const event = cancellationRequestedEventSchema.parse((await readStream(db.pool, orderId)).at(-1));
    expect(event.payload.fromState).toBe(from);
  });

  it('answers a second cancel with 202 and records one cancellation', async () => {
    const { orderId } = (await post(body)).json();
    expect((await cancelPost(orderId)).statusCode).toBe(202);
    expect((await cancelPost(orderId)).statusCode).toBe(202);
    expect((await types(orderId)).filter((t) => t === 'CancellationRequested')).toHaveLength(1);
  });

  it.each([
    ['a confirmed order', [
      { type: 'StockReserved', payload: { reservationId: RESERVATION } },
      { type: 'PaymentSucceeded', payload: { paymentId: RESERVATION, amount: 1 } },
      { type: 'StockCommitted', payload: { reservationId: RESERVATION } },
      { type: 'OrderConfirmed', payload: { total: 1 } },
    ]],
    ['a rejected order', [{ type: 'OrderRejected', payload: { reason: 'out_of_stock', missingLines: [] } }]],
    ['an order whose payment failed', [
      { type: 'StockReserved', payload: { reservationId: RESERVATION } },
      { type: 'PaymentFailed', payload: { reason: 'card_declined' } },
      { type: 'StockReleased', payload: { reservationId: RESERVATION } },
    ]],
    ['an expired order', [
      { type: 'StockReserved', payload: { reservationId: RESERVATION } },
      { type: 'PaymentTimedOut', payload: { deadlineAt: '2026-12-13T10:00:30.000Z' } },
      { type: 'StockReleased', payload: { reservationId: RESERVATION } },
      { type: 'OrderExpired', payload: { reason: 'payment_timeout' } },
    ]],
    ['an order whose payment is being released', [
      { type: 'StockReserved', payload: { reservationId: RESERVATION } },
      { type: 'PaymentFailed', payload: { reason: 'card_declined' } },
    ]],
  ])('refuses %s with 409 and records nothing', async (_name, events) => {
    const { orderId } = (await post(body)).json();
    await record(orderId, ...events);
    const before = await types(orderId);
    const res = await cancelPost(orderId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('order_not_cancellable');
    expect(await types(orderId)).toEqual(before);
  });

  it('refuses a cancelled order with 409', async () => {
    const { orderId } = (await post(body)).json();
    await record(orderId, { type: 'CancellationRequested', payload: { reason: 'x', fromState: 'Placed' } }, { type: 'OrderCancelled', payload: { reason: 'x' } });
    expect((await cancelPost(orderId)).statusCode).toBe(409);
  });

  it('answers 503 with Retry-After, recording nothing, when the order changes under every attempt', async () => {
    const { orderId } = (await post(body)).json();
    const busy = await createTestApp(
      buildApp({
        serviceName: 'order-service',
        cancelOrder: async () => {
          throw new ConcurrencyError(orderId, 1);
        },
      }),
    );
    const res = await busy.inject({ method: 'POST', url: `/orders/${orderId}/cancel` });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.json().error).toBe('order_busy');
    expect(await types(orderId)).toEqual(['OrderPlaced']);
    await busy.close();
  });

  it('answers 404 for an unknown order, 400 for a bad id or reason', async () => {
    expect((await cancelPost('11111111-1111-4111-8111-111111111111')).statusCode).toBe(404);
    expect((await cancelPost('not-a-uuid')).statusCode).toBe(400);
    const { orderId } = (await post(body)).json();
    expect((await cancelPost(orderId, { reason: '' })).statusCode).toBe(400);
    expect(await types(orderId)).toEqual(['OrderPlaced']);
  });
});

describe('GET /admin/orders/:id/events', () => {
  it('returns the raw event stream in order, with id, version, time, actor, causation and payload', async () => {
    const { orderId } = (await post(body, { 'x-customer-id': 'cust-9' })).json();
    await withTransaction(db.pool, (client) =>
      appendEvents(client, {
        streamId: orderId,
        expectedVersion: 1,
        events: [{ type: 'StockReserved', payload: { reservationId: '22222222-2222-4222-8222-222222222222' } }],
        actor: { kind: 'system', id: 'inventory-service' },
        correlationId: orderId,
        causationId: 'cause-1',
      }),
    );

    const res = await app.inject({ method: 'GET', url: `/admin/orders/${orderId}/events` });
    expect(res.statusCode).toBe(200);
    const parsed = orderEventsResponseSchema.parse(res.json());
    expect(parsed.events).toEqual(await readStream(db.pool, orderId));
    expect(parsed.events.map((e) => [e.version, e.type, e.actor])).toEqual([
      [1, 'OrderPlaced', { kind: 'customer', id: 'cust-9' }],
      [2, 'StockReserved', { kind: 'system', id: 'inventory-service' }],
    ]);
    expect(parsed.events[1]).toMatchObject({ causationId: 'cause-1', payload: { reservationId: '22222222-2222-4222-8222-222222222222' } });
  });

  it('answers 404 for an order that has no events and 400 for an id that is not a UUID', async () => {
    expect((await app.inject({ method: 'GET', url: '/admin/orders/11111111-1111-4111-8111-111111111111/events' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/admin/orders/not-an-id/events' })).statusCode).toBe(400);
  });
});

describe('outbox relay to the Redis Stream', () => {
  it('publishes each event once, marks it published, and redelivers after a publisher failure', async () => {
    const res = await post(body);
    const orderId = res.json().orderId as string;
    const entriesFor = async () =>
      (await rd.redis.xrange(rd.stream, '-', '+')).filter(([, f]) => f[f.indexOf('streamId') + 1] === orderId);

    let failNext = true;
    const relay = createRelay({
      pool: db.pool,
      publishers: {
        rabbit: async () => undefined, // commands and deadlines are covered in saga.int.test.ts
        schedule: async () => undefined,
        stream: async (row) => {
          if (failNext) {
            failNext = false;
            throw new Error('redis down');
          }
          await publishEvent(rd.redis, rd.stream, row.message as Parameters<typeof publishEvent>[2]);
        },
      },
    });

    await expect(relay.drain()).rejects.toThrow('redis down');
    expect(await entriesFor()).toHaveLength(0);
    expect(Number((await db.pool.query("SELECT count(*) FROM outbox WHERE published_at IS NULL AND message->>'streamId' = $1", [orderId])).rows[0].count)).toBe(1);

    while ((await relay.drain()) > 0); // earlier tests left rows behind, and one pass publishes a batch
    expect(await entriesFor()).toHaveLength(1);
    const [, fields] = (await entriesFor())[0]!;
    expect(JSON.parse(fields[fields.indexOf('data') + 1]!)).toMatchObject({ type: 'OrderPlaced', streamId: orderId, version: 1 });

    await relay.drain();
    expect(await entriesFor()).toHaveLength(1);
    expect(ORDER_EVENTS_STREAM).toBe('orders.events');
  });
});

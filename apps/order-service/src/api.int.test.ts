import { ORDER_EVENTS_STREAM, orderPlacedEventSchema, placeOrderResponseSchema } from '@dop/contracts';
import { createRelay } from '@dop/outbox';
import { publishEvent } from '@dop/streams';
import { createTestDb, createTestRedis, testUrls, type TestDb, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { seedCatalogue } from './domain/catalogue';
import { readStream } from './eventstore';
import { orderMigrations } from './migrations';
import { createPlaceOrder } from './place-order';

let db: TestDb;
let rd: TestRedis;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  db = await createTestDb(testUrls.orders, orderMigrations());
  rd = createTestRedis();
  app = buildApp({ serviceName: 'order-service', placeOrder: createPlaceOrder({ pool: db.pool, catalogue: seedCatalogue }) });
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
        rabbit: async () => undefined, // commands are covered in saga.int.test.ts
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

    await relay.drain();
    expect(await entriesFor()).toHaveLength(1);
    const [, fields] = (await entriesFor())[0]!;
    expect(JSON.parse(fields[fields.indexOf('data') + 1]!)).toMatchObject({ type: 'OrderPlaced', streamId: orderId, version: 1 });

    await relay.drain();
    expect(await entriesFor()).toHaveLength(1);
    expect(ORDER_EVENTS_STREAM).toBe('orders.events');
  });
});

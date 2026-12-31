import { randomUUID } from 'node:crypto';
import { reservationResponseSchema, reserveStockSchema, stockResponseSchema } from '@dop/contracts';
import { withTransaction } from '@dop/db';
import { createTestApp, createTestDb, httpShape, jsonShape, testUrls, type TestApp, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { inventoryMigrations } from './migrations';
import { reserveStock } from './reserve';

let db: TestDb;
let app: TestApp;
const orderId = randomUUID();

beforeAll(async () => {
  db = await createTestDb(testUrls.inventory, inventoryMigrations());
  app = await createTestApp(buildApp({ serviceName: 'inventory-service', pool: db.pool }));
  const command = reserveStockSchema.parse({
    messageId: randomUUID(),
    schemaVersion: 1,
    type: 'ReserveStock',
    orderId,
    correlationId: orderId,
    causationId: randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: { kind: 'system', id: 'order-service' },
    payload: { lines: [{ sku: 'SKU-RARE', qty: 2 }] },
  });
  await withTransaction(db.pool, (client) => reserveStock(client, command));
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const get = (url: string) => app.inject({ method: 'GET', url });

describe('reading stock', () => {
  it('lists every SKU in order, with what is still available', async () => {
    const res = await get('/stock');
    expect(res.statusCode).toBe(200);
    expect(stockResponseSchema.parse(res.json()).stock).toEqual([
      { sku: 'SKU-GADGET', onHand: 50, reserved: 0, available: 50 },
      { sku: 'SKU-RARE', onHand: 3, reserved: 2, available: 1 },
      { sku: 'SKU-SOLDOUT', onHand: 0, reserved: 0, available: 0 },
      { sku: 'SKU-WIDGET', onHand: 100, reserved: 0, available: 100 },
    ]);
  });

  it('reads one SKU', async () => {
    expect(httpShape(await get('/stock/SKU-RARE'))).toEqual(jsonShape(200, { sku: 'SKU-RARE', onHand: 3, reserved: 2, available: 1 }));
  });

  it('answers 404 for an unknown SKU and 400 for an empty one', async () => {
    expect(httpShape(await get('/stock/SKU-NOPE'))).toEqual(jsonShape(404, { error: 'not_found', message: 'No such SKU' }));
    expect(httpShape(await get('/stock/'))).toEqual(jsonShape(400, { error: 'invalid_sku' }));
  });
});

describe('reading the Reservation of an Order', () => {
  it('returns its status and lines', async () => {
    const res = await get(`/orders/${orderId}/reservation`);
    expect(res.statusCode).toBe(200);
    expect(reservationResponseSchema.parse(res.json())).toMatchObject({ orderId, status: 'reserved', lines: [{ sku: 'SKU-RARE', qty: 2 }] });
  });

  it('answers 404 for an Order without one and 400 for a bad id', async () => {
    expect(httpShape(await get(`/orders/${randomUUID()}/reservation`))).toEqual(jsonShape(404, { error: 'not_found', message: 'No reservation recorded for this order' }));
    expect(httpShape(await get('/orders/not-a-uuid/reservation'))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
  });
});

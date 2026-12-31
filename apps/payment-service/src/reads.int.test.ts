import { randomUUID } from 'node:crypto';
import { chargePaymentSchema, orderPaymentsResponseSchema, paymentsResponseSchema, refundPaymentSchema, type SimulationMode } from '@dop/contracts';
import { withTransaction } from '@dop/db';
import { createTestApp, createTestDb, httpShape, jsonShape, testUrls, type TestApp, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { chargePayment } from './charge';
import { paymentMigrations } from './migrations';
import { mockProvider } from './provider';
import { refundPayment } from './refund';

let db: TestDb;
let app: TestApp;
const provider = mockProvider();
const refunded = randomUUID();
const declined = randomUUID();
const hung = randomUUID();

const message = (type: string, orderId: string, payload: unknown) => ({
  messageId: randomUUID(),
  schemaVersion: 1,
  type,
  orderId,
  correlationId: orderId,
  causationId: randomUUID(),
  occurredAt: new Date().toISOString(),
  actor: { kind: 'system', id: 'order-service' },
  payload,
});
const charge = (orderId: string, simulate: SimulationMode) =>
  withTransaction(db.pool, (client) => chargePayment(client, chargePaymentSchema.parse(message('ChargePayment', orderId, { amount: 1500, simulate })), provider, 1));

beforeAll(async () => {
  db = await createTestDb(testUrls.payments, paymentMigrations());
  app = await createTestApp(buildApp({ serviceName: 'payment-service', pool: db.pool }));
  await charge(refunded, 'success');
  const { rows } = await db.pool.query('SELECT payment_id FROM payments WHERE order_id = $1', [refunded]);
  await withTransaction(db.pool, (client) => refundPayment(client, refundPaymentSchema.parse(message('RefundPayment', refunded, { paymentId: rows[0].payment_id, amount: 1500 })), provider));
  await charge(declined, 'decline');
  await charge(hung, 'hang');
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const get = (url: string) => app.inject({ method: 'GET', url });
const list = async (url: string) => {
  const res = await get(url);
  expect(res.statusCode).toBe(200);
  return paymentsResponseSchema.parse(res.json()).payments;
};

describe('reading the payments of an Order', () => {
  it('returns the charge, then its Refund', async () => {
    const res = await get(`/orders/${refunded}/payments`);
    expect(res.statusCode).toBe(200);
    const body = orderPaymentsResponseSchema.parse(res.json());
    expect(body.orderId).toBe(refunded);
    expect(body.payments).toMatchObject([
      { orderId: refunded, kind: 'charge', status: 'succeeded', amountCents: 1500, simulate: 'success', reason: null },
      { orderId: refunded, kind: 'refund', status: 'succeeded', amountCents: 1500 },
    ]);
  });

  it('says why a charge was declined', async () => {
    const body = orderPaymentsResponseSchema.parse((await get(`/orders/${declined}/payments`)).json());
    expect(body.payments).toMatchObject([{ status: 'declined', reason: 'card_declined' }]);
  });

  it('answers 404 for an Order without one and 400 for a bad id', async () => {
    expect(httpShape(await get(`/orders/${randomUUID()}/payments`))).toEqual(jsonShape(404, { error: 'not_found', message: 'No payment recorded for this order' }));
    expect(httpShape(await get('/orders/not-a-uuid/payments'))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
  });
});

describe('listing payments', () => {
  it('lists them newest first, up to the limit', async () => {
    const all = await list('/payments');
    expect(all.map((p) => [p.orderId, p.kind])).toEqual([[hung, 'charge'], [declined, 'charge'], [refunded, 'refund'], [refunded, 'charge']]);
    expect(await list('/payments?limit=1')).toEqual(all.slice(0, 1));
  });

  it('keeps only the status asked for', async () => {
    expect((await list('/payments?status=pending')).map((p) => p.orderId)).toEqual([hung]);
  });

  it('answers 400 for an unknown status or a limit out of range', async () => {
    for (const query of ['status=lost', 'limit=0', 'limit=501']) {
      const res = await get(`/payments?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'invalid_request', issues: [{}] });
    }
  });
});

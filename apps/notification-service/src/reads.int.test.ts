import { randomUUID } from 'node:crypto';
import { emailsResponseSchema, orderEmailsResponseSchema } from '@dop/contracts';
import { createTestApp, createTestDb, httpShape, jsonShape, testUrls, type TestApp, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { notificationMigrations } from './migrations';

let db: TestDb;
let app: TestApp;
const sent = randomUUID();
const failed = randomUUID();
const skipped = randomUUID();
const open = randomUUID();

beforeAll(async () => {
  db = await createTestDb(testUrls.notifications, notificationMigrations());
  app = await createTestApp(buildApp({ serviceName: 'notification-service', pool: db.pool }));
  // `skipped` has no contact: that is why its email was skipped. `open` is an order that has not ended yet.
  await db.pool.query("INSERT INTO order_contacts (order_id, customer_id) VALUES ($1, 'ada'), ($2, 'ada'), ($3, 'ada')", [sent, failed, open]);
  await db.pool.query(
    `INSERT INTO email_log (event_id, order_id, template, recipient, status, attempts, last_error, created_at, sent_at) VALUES
      (gen_random_uuid(), $1, 'order-confirmed', 'ada@customers.example.test', 'sent', 1, NULL, '2026-01-01T10:00:00Z', '2026-01-01T10:00:01Z'),
      (gen_random_uuid(), $2, 'payment-failed', 'ada@customers.example.test', 'failed', 5, 'ECONNREFUSED', '2026-01-01T11:00:00Z', NULL),
      (gen_random_uuid(), $3, 'order-expired', NULL, 'skipped', 0, NULL, '2026-01-01T12:00:00Z', NULL)`,
    [sent, failed, skipped],
  );
});
afterAll(async () => {
  await app.close();
  await db.drop();
});

const get = (url: string) => app.inject({ method: 'GET', url });
const ofOrder = async (id: string) => {
  const res = await get(`/orders/${id}/emails`);
  expect(res.statusCode).toBe(200);
  return orderEmailsResponseSchema.parse(res.json());
};
const list = async (url: string) => {
  const res = await get(url);
  expect(res.statusCode).toBe(200);
  return emailsResponseSchema.parse(res.json()).emails;
};

describe('reading the emails of an Order', () => {
  it('returns each email and how sending it went', async () => {
    expect(await ofOrder(sent)).toMatchObject({
      orderId: sent,
      emails: [{ orderId: sent, template: 'order-confirmed', recipient: 'ada@customers.example.test', status: 'sent', attempts: 1, lastError: null, createdAt: '2026-01-01T10:00:00.000Z', sentAt: '2026-01-01T10:00:01.000Z' }],
    });
    expect((await ofOrder(failed)).emails).toMatchObject([{ status: 'failed', attempts: 5, lastError: 'ECONNREFUSED', sentAt: null }]);
  });

  it('returns a skipped email though the customer is unknown', async () => {
    expect((await ofOrder(skipped)).emails).toMatchObject([{ status: 'skipped', recipient: null }]);
  });

  it('returns an empty list for an Order that has had none yet', async () => {
    expect(await ofOrder(open)).toEqual({ orderId: open, emails: [] });
  });

  it('answers 404 for an Order never seen and 400 for a bad id', async () => {
    expect(httpShape(await get(`/orders/${randomUUID()}/emails`))).toEqual(jsonShape(404, { error: 'not_found', message: 'This order has not been seen' }));
    expect(httpShape(await get('/orders/not-a-uuid/emails'))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
  });
});

describe('listing emails', () => {
  it('lists them newest first, up to the limit', async () => {
    const all = await list('/emails');
    expect(all.map((e) => e.orderId)).toEqual([skipped, failed, sent]);
    expect(await list('/emails?limit=2')).toEqual(all.slice(0, 2));
  });

  it('keeps only the status asked for', async () => {
    expect((await list('/emails?status=failed')).map((e) => e.orderId)).toEqual([failed]);
  });

  it('answers 400 for an unknown status or a limit out of range', async () => {
    for (const query of ['status=lost', 'limit=0', 'limit=501']) {
      const res = await get(`/emails?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'invalid_request', issues: [{}] });
    }
  });
});

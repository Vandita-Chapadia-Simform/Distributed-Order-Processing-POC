import { createTestApp, httpShape, internalError, JSON_CONTENT_TYPE, jsonShape, routeNotFound } from '@dop/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { DomainError } from './domain/order';
import { ConcurrencyError } from './eventstore';
import { IdempotencyKeyReusedError } from './place-order';

// Characterization tests: the HTTP behaviour Fastify had, now the parity oracle the NestJS app must keep
// (docs/design/nestjs-migration.md, section 3.3). Only the app builder changed when the service moved to Nest.
const orderId = '11111111-1111-4111-8111-111111111111';
const app = await createTestApp(
  buildApp({
    serviceName: 'order-service',
    placeOrder: async () => ({ orderId }),
    cancelOrder: async () => ({ orderId }),
    readEvents: async () => {
      throw new Error('event store unreachable');
    },
  }),
);
afterAll(() => app.close());

/** Use cases that echo the customer they were given, or fail the way each order id says. */
const missingId = '22222222-2222-4222-8222-222222222222';
const finishedId = '33333333-3333-4333-8333-333333333333';
const placedId = '44444444-4444-4444-8444-444444444444';
const busyId = '55555555-5555-4555-8555-555555555555';
const picky = await createTestApp(buildApp({
  serviceName: 'order-service',
  placeOrder: async ({ idempotencyKey, customerId, lines }) => {
    if (idempotencyKey === 'reused') throw new IdempotencyKeyReusedError(idempotencyKey);
    if (lines.some((line) => line.sku === 'NOPE')) throw new DomainError('unknown_sku', 'Unknown SKU NOPE');
    return { orderId: customerId ?? 'no customer' };
  },
  cancelOrder: async ({ orderId: id, customerId }) => {
    if (id === missingId) throw new DomainError('order_not_found', 'No such order');
    if (id === finishedId) throw new DomainError('order_not_cancellable', 'Too late to cancel');
    if (id === placedId) throw new DomainError('order_already_placed', 'Already placed');
    if (id === busyId) throw new ConcurrencyError(id, 3);
    return { orderId: customerId ?? 'no customer' };
  },
  readEvents: async () => [],
}));
afterAll(() => picky.close());
/** No use cases: only /health. */
const bare = await createTestApp(buildApp({ serviceName: 'order-service' }));
afterAll(() => bare.close());

const json = { 'content-type': 'application/json' };
const placeHeaders = { ...json, 'idempotency-key': 'parity-key' };
const oneLine = JSON.stringify({ lines: [{ sku: 'SKU-1', qty: 1 }] });
const accepted = jsonShape(202, { orderId });

describe('order-service HTTP behaviour', () => {
  describe('routing', () => {
    it('answers 404 with the route in the body for an unmatched path', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/nope' }))).toEqual(routeNotFound('GET', '/nope'));
    });

    it('answers 404 for an unmatched method on a known path, OPTIONS included', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/orders' }))).toEqual(routeNotFound('GET', '/orders'));
      expect(httpShape(await app.inject({ method: 'OPTIONS', url: '/orders' }))).toEqual(routeNotFound('OPTIONS', '/orders'));
    });

    it('matches paths strictly: a trailing slash or other case is 404', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: '/orders/', headers: placeHeaders, payload: oneLine }))).toEqual(routeNotFound('POST', '/orders/'));
      expect(httpShape(await app.inject({ method: 'POST', url: '/ORDERS', headers: placeHeaders, payload: oneLine }))).toEqual(routeNotFound('POST', '/ORDERS'));
    });

    it('answers HEAD on a GET route with the same status and Content-Type and no body', async () => {
      expect(httpShape(await app.inject({ method: 'HEAD', url: '/health' }))).toEqual({ status: 200, contentType: JSON_CONTENT_TYPE, body: '' });
    });

    it('sends no X-Powered-By header', async () => {
      expect((await app.inject({ method: 'GET', url: '/health' })).headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('request bodies (the custom application/json parser)', () => {
    it('answers malformed JSON with 400 and the JSON.parse message', async () => {
      const res = await app.inject({ method: 'POST', url: '/orders', headers: placeHeaders, payload: '{bad' });
      expect(httpShape(res)).toEqual(
        jsonShape(400, { statusCode: 400, error: 'Bad Request', message: "Expected property name or '}' in JSON at position 1 (line 1 column 2)" }),
      );
    });

    it('reads an empty JSON body as {}', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: `/orders/${orderId}/cancel`, headers: json, payload: '' }))).toEqual(accepted);
      const res = await app.inject({ method: 'POST', url: '/orders', headers: placeHeaders, payload: '' });
      expect(httpShape(res)).toEqual(
        jsonShape(400, {
          error: 'invalid_request',
          issues: [{ expected: 'array', code: 'invalid_type', path: ['lines'], message: 'Invalid input: expected array, received undefined' }],
        }),
      );
    });

    it('accepts a cancel with no body and no Content-Type', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: `/orders/${orderId}/cancel` }))).toEqual(accepted);
    });

    it('accepts application/json with a charset', async () => {
      const headers = { 'content-type': 'application/json; charset=utf-8', 'idempotency-key': 'parity-key' };
      expect(httpShape(await app.inject({ method: 'POST', url: '/orders', headers, payload: oneLine }))).toEqual(accepted);
    });

    it('passes a text/plain body through as a string, which then fails validation', async () => {
      const res = await app.inject({ method: 'POST', url: '/orders', headers: { 'content-type': 'text/plain', 'idempotency-key': 'parity-key' }, payload: oneLine });
      expect(httpShape(res)).toEqual(
        jsonShape(400, {
          error: 'invalid_request',
          issues: [{ expected: 'object', code: 'invalid_type', path: [], message: 'Invalid input: expected object, received string' }],
        }),
      );
    });

    it('answers an unsupported content type with 415', async () => {
      const headers = { 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': 'parity-key' };
      expect(httpShape(await app.inject({ method: 'POST', url: '/orders', headers, payload: 'lines=1' }))).toEqual(
        jsonShape(415, { statusCode: 415, code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE', error: 'Unsupported Media Type', message: 'Unsupported Media Type' }),
      );
    });
  });

  describe('errors', () => {
    it('answers a validation failure with invalid_request and the Zod issues', async () => {
      const res = await app.inject({ method: 'POST', url: '/orders', headers: placeHeaders, payload: { lines: [] } });
      expect(httpShape(res)).toEqual(
        jsonShape(400, {
          error: 'invalid_request',
          issues: [{ origin: 'array', code: 'too_small', minimum: 1, inclusive: true, path: ['lines'], message: 'Too small: expected array to have >=1 items' }],
        }),
      );
    });

    it('answers a thrown error with 500 and its message', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: `/admin/orders/${orderId}/events` }))).toEqual(internalError('event store unreachable'));
    });
  });

  describe('headers, the order of checks, and how failures map to statuses', () => {
    it('asks for the Idempotency-Key before it reads the body', async () => {
      const required = jsonShape(400, { error: 'idempotency_key_required', message: 'Send an Idempotency-Key header' });
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders', headers: json, payload: { lines: [] } }))).toEqual(required);
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders', headers: { ...json, 'idempotency-key': '   ' }, payload: oneLine }))).toEqual(required);
    });

    it('names the customer from X-Customer-Id, trimmed; a place without one is anonymous', async () => {
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders', headers: { ...placeHeaders, 'x-customer-id': ' bob ' }, payload: oneLine }))).toEqual(jsonShape(202, { orderId: 'bob' }));
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders', headers: { ...placeHeaders, 'x-customer-id': '  ' }, payload: oneLine }))).toEqual(jsonShape(202, { orderId: 'anonymous' }));
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders', headers: placeHeaders, payload: oneLine }))).toEqual(jsonShape(202, { orderId: 'anonymous' }));
      expect(httpShape(await picky.inject({ method: 'POST', url: `/orders/${orderId}/cancel`, headers: { 'x-customer-id': ' bob ' } }))).toEqual(jsonShape(202, { orderId: 'bob' }));
      expect(httpShape(await picky.inject({ method: 'POST', url: `/orders/${orderId}/cancel` }))).toEqual(jsonShape(202, { orderId: 'no customer' }));
    });

    it('answers 422 to a reused Idempotency-Key and to a domain error when placing', async () => {
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders', headers: { ...json, 'idempotency-key': 'reused' }, payload: oneLine }))).toEqual(
        jsonShape(422, { error: 'idempotency_key_reused', message: 'Idempotency-Key reused was already used for a different request' }),
      );
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders', headers: placeHeaders, payload: { lines: [{ sku: 'NOPE', qty: 1 }] } }))).toEqual(
        jsonShape(422, { error: 'unknown_sku', message: 'Unknown SKU NOPE' }),
      );
    });

    it('answers a cancel with 404, 409 or 422 by domain error, and 503 with Retry-After when the order stays busy', async () => {
      const cancel = (id: string) => picky.inject({ method: 'POST', url: `/orders/${id}/cancel` });
      expect(httpShape(await cancel(missingId))).toEqual(jsonShape(404, { error: 'order_not_found', message: 'No such order' }));
      expect(httpShape(await cancel(finishedId))).toEqual(jsonShape(409, { error: 'order_not_cancellable', message: 'Too late to cancel' }));
      expect(httpShape(await cancel(placedId))).toEqual(jsonShape(422, { error: 'order_already_placed', message: 'Already placed' }));
      const busy = await cancel(busyId);
      expect(httpShape(busy)).toEqual(jsonShape(503, { error: 'order_busy', message: 'The order changed while cancelling; try again' }));
      expect(busy.headers['retry-after']).toBe('1');
    });

    it('checks the order id before the cancel body', async () => {
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders/not-a-uuid/cancel', headers: json, payload: { reason: '' } }))).toEqual(
        jsonShape(400, { error: 'invalid_order_id' }),
      );
    });

    it("answers 404 for an order with no events, and 400 for an id that is not a UUID", async () => {
      expect(httpShape(await picky.inject({ method: 'GET', url: `/admin/orders/${orderId}/events` }))).toEqual(jsonShape(404, { error: 'not_found', message: 'No such order' }));
      expect(httpShape(await picky.inject({ method: 'GET', url: '/admin/orders/not-a-uuid/events' }))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
    });

    it('lets an empty path segment reach the route, which answers its own 400', async () => {
      expect(httpShape(await picky.inject({ method: 'POST', url: '/orders//cancel' }))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
      expect(httpShape(await picky.inject({ method: 'GET', url: '/admin/orders//events' }))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
    });

    it('registers a route only with its use case', async () => {
      expect(httpShape(await bare.inject({ method: 'POST', url: '/orders', headers: placeHeaders, payload: oneLine }))).toEqual(routeNotFound('POST', '/orders'));
      expect(httpShape(await bare.inject({ method: 'POST', url: `/orders/${orderId}/cancel` }))).toEqual(routeNotFound('POST', `/orders/${orderId}/cancel`));
      expect(httpShape(await bare.inject({ method: 'GET', url: `/admin/orders/${orderId}/events` }))).toEqual(routeNotFound('GET', `/admin/orders/${orderId}/events`));
    });
  });
});

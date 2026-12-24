import { httpShape, internalError, JSON_CONTENT_TYPE, jsonShape, routeNotFound } from '@dop/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';

// Characterization tests: Fastify's HTTP behaviour today, the parity oracle for the NestJS migration
// (docs/design/nestjs-migration.md, section 3.3). When the service moves to Nest, only the app builder changes.
const orderId = '11111111-1111-4111-8111-111111111111';
const app = buildApp({
  serviceName: 'order-service',
  placeOrder: async () => ({ orderId }),
  cancelOrder: async () => ({ orderId }),
  readEvents: async () => {
    throw new Error('event store unreachable');
  },
});
afterAll(() => app.close());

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
});

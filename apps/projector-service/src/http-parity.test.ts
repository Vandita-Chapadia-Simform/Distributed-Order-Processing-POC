import type { Pool } from '@dop/db';
import { createTestApp, httpShape, internalError, JSON_CONTENT_TYPE, jsonShape, routeNotFound } from '@dop/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { RebuildInProgressError, type RunningProjector } from './projection';

// Characterization tests: the HTTP behaviour Fastify had, now the parity oracle the NestJS app must keep
// (docs/design/nestjs-migration.md, section 3.3). Only the app builder changed when the service moved to Nest.
const orderId = '11111111-1111-4111-8111-111111111111';
const failingId = '22222222-2222-4222-8222-222222222222';

/** A read model with no rows, whose queries for `failingId` fail. */
const pool = {
  query: async (_sql: string, params: unknown[] = []) => {
    if (params.includes(failingId)) throw new Error('read model unreachable');
    return { rows: [] };
  },
} as unknown as Pool;

const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool }));
afterAll(() => app.close());

/** A projector that answers what these routes ask of it; the rest is never called here. */
const projector = (name: string, overrides: Partial<RunningProjector> = {}): RunningProjector => ({
  name,
  group: `${name}-group`,
  stop: async () => undefined,
  done: new Promise(() => undefined),
  halted: () => undefined,
  stuck: () => undefined,
  isBlocked: () => false,
  backlog: () => Promise.reject(new Error('not used')),
  status: () => Promise.reject(new Error('not used')),
  rebuild: async () => undefined,
  ...overrides,
});
const projectors = [
  projector('summary'),
  projector('busy', { rebuild: () => Promise.reject(new RebuildInProgressError('busy')) }),
  projector('broken', { halted: () => new Error('Gap in stream x') }),
];
const withProjectors = await createTestApp(buildApp({ serviceName: 'projector-service', projectors }));
afterAll(() => withProjectors.close());

const notVisible = jsonShape(404, { error: 'not_found', message: 'Order not visible yet, retry shortly' });

describe('projector-service HTTP behaviour', () => {
  describe('routing', () => {
    it('answers 404 with the route in the body for an unmatched path', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/nope' }))).toEqual(routeNotFound('GET', '/nope'));
    });

    it('answers 404 for an unmatched method on a known path, OPTIONS included', async () => {
      expect(httpShape(await app.inject({ method: 'DELETE', url: `/orders/${orderId}` }))).toEqual(routeNotFound('DELETE', `/orders/${orderId}`));
      expect(httpShape(await app.inject({ method: 'OPTIONS', url: '/health' }))).toEqual(routeNotFound('OPTIONS', '/health'));
    });

    it('matches paths strictly: a trailing slash or other case is 404', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: `/orders/${orderId}/` }))).toEqual(routeNotFound('GET', `/orders/${orderId}/`));
      expect(httpShape(await app.inject({ method: 'GET', url: '/Admin/read-models' }))).toEqual(routeNotFound('GET', '/Admin/read-models'));
    });

    it('answers HEAD on a GET route with the same status and Content-Type and no body', async () => {
      expect(httpShape(await app.inject({ method: 'HEAD', url: '/health' }))).toEqual({ status: 200, contentType: JSON_CONTENT_TYPE, body: '' });
    });

    it('sends no X-Powered-By header', async () => {
      expect((await app.inject({ method: 'GET', url: '/health' })).headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('Retry-After on an order not projected yet', () => {
    it('sets Retry-After: 1 on the 404 for an order and its timeline', async () => {
      for (const url of [`/orders/${orderId}`, `/orders/${orderId}/timeline`]) {
        const res = await app.inject({ method: 'GET', url });
        expect(httpShape(res)).toEqual(notVisible);
        expect(res.headers['retry-after']).toBe('1');
      }
    });

    it('keeps Retry-After on HEAD', async () => {
      const res = await app.inject({ method: 'HEAD', url: `/orders/${orderId}` });
      expect(httpShape(res)).toEqual({ status: 404, contentType: JSON_CONTENT_TYPE, body: '' });
      expect(res.headers['retry-after']).toBe('1');
    });
  });

  describe('request bodies (Fastify default parsers)', () => {
    const rebuild = '/admin/read-models/order_summary/rebuild';

    it('answers malformed JSON with 400 FST_ERR_CTP_INVALID_JSON_BODY', async () => {
      const res = await app.inject({ method: 'POST', url: rebuild, headers: { 'content-type': 'application/json' }, payload: '{bad' });
      expect(httpShape(res)).toEqual(
        jsonShape(400, { statusCode: 400, code: 'FST_ERR_CTP_INVALID_JSON_BODY', error: 'Bad Request', message: "Body is not valid JSON but content-type is set to 'application/json'" }),
      );
    });

    it('answers an empty JSON body with 400 FST_ERR_CTP_EMPTY_JSON_BODY', async () => {
      const res = await app.inject({ method: 'POST', url: rebuild, headers: { 'content-type': 'application/json' }, payload: '' });
      expect(httpShape(res)).toEqual(
        jsonShape(400, { statusCode: 400, code: 'FST_ERR_CTP_EMPTY_JSON_BODY', error: 'Bad Request', message: "Body cannot be empty when content-type is set to 'application/json'" }),
      );
    });

    it('reaches the route with no body and no Content-Type', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: rebuild }))).toEqual(jsonShape(404, { error: 'unknown_read_model' }));
    });

    it('answers an unsupported content type with 415', async () => {
      const res = await app.inject({ method: 'POST', url: rebuild, headers: { 'content-type': 'application/xml' }, payload: '<x/>' });
      expect(httpShape(res)).toEqual(
        jsonShape(415, { statusCode: 415, code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE', error: 'Unsupported Media Type', message: 'Unsupported Media Type' }),
      );
    });
  });

  describe('errors', () => {
    it('answers an invalid parameter with the route-specific error', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/orders/not-a-uuid' }))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
    });

    it('answers a thrown error with 500 and its message', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: `/orders/${failingId}` }))).toEqual(internalError('read model unreachable'));
    });
  });

  describe('read model health and rebuilds', () => {
    it('answers 503 with the halted body when a read model has halted', async () => {
      expect(httpShape(await withProjectors.inject({ method: 'GET', url: '/health' }))).toEqual(
        jsonShape(503, { status: 'halted', service: 'projector-service', reason: 'broken: Gap in stream x' }),
      );
    });

    it('answers 202 with the read model when its rebuild starts', async () => {
      expect(httpShape(await withProjectors.inject({ method: 'POST', url: '/admin/read-models/summary/rebuild' }))).toEqual(
        jsonShape(202, { name: 'summary', group: 'summary-group', status: 'rebuilding' }),
      );
    });

    it('answers 409 while a rebuild of that read model runs', async () => {
      expect(httpShape(await withProjectors.inject({ method: 'POST', url: '/admin/read-models/busy/rebuild' }))).toEqual(
        jsonShape(409, { error: 'rebuild_in_progress', message: 'The busy read model is already being rebuilt' }),
      );
    });
  });

  describe('an empty path segment', () => {
    it('reaches the route, which answers its own 400', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/orders/' }))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
      expect(httpShape(await app.inject({ method: 'GET', url: '/orders//timeline' }))).toEqual(jsonShape(400, { error: 'invalid_order_id' }));
      expect(httpShape(await app.inject({ method: 'GET', url: '/customers//stats' }))).toEqual(jsonShape(400, { error: 'invalid_customer_id' }));
      expect(httpShape(await app.inject({ method: 'POST', url: '/admin/read-models//rebuild' }))).toEqual(jsonShape(400, { error: 'invalid_read_model' }));
    });

    it('still answers 404 with no segment at all', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/orders' }))).toEqual(routeNotFound('GET', '/orders'));
    });
  });
});

import { createTestApp, httpShape, internalError, JSON_CONTENT_TYPE, jsonShape, routeNotFound } from '@dop/testing';
import type { ReplayOutcome } from '@dop/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import type { Ops } from './ops';

// Characterization tests: the HTTP behaviour Fastify had, now the parity oracle the NestJS app must keep
// (docs/design/nestjs-migration.md, section 3.3). Only the app builder changed when the service moved to Nest.
const replayed = { replayed: 0, refused: 0, results: [] };
const ops: Ops = {
  knows: () => true,
  list: async () => [],
  replay: async () => undefined,
  replayAll: async () => replayed,
  discard: async () => false,
  stats: async () => {
    throw new Error('rabbitmq unreachable');
  },
  audit: async () => [],
  close: async () => {},
};
const app = await createTestApp(buildApp({ serviceName: 'ops-api', ops }));
afterAll(() => app.close());

/** Knows every queue but `nope`; replaying `refused` is refused, any other dead letter does not exist. */
const refusal: ReplayOutcome = { queue: 'orders.dlq', id: 'refused', outcome: 'refused', reason: 'replayed too often', replayCount: 3 };
const picky = await createTestApp(buildApp({ serviceName: 'ops-api', ops: { ...ops, knows: (queue) => queue !== 'nope', replay: async (_queue, id) => (id === 'refused' ? refusal : undefined) } }));
afterAll(() => picky.close());
const needOperator = jsonShape(400, { error: 'operator_required', message: 'Send the operator as the x-operator-id header' });

const operator = { 'x-operator-id': 'parity-operator' };

describe('ops-api HTTP behaviour', () => {
  describe('routing', () => {
    it('answers 404 with the route in the body for an unmatched path', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/nope' }))).toEqual(routeNotFound('GET', '/nope'));
    });

    it('answers 404 for an unmatched method on a known path, OPTIONS included', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/dead-letters/replay' }))).toEqual(routeNotFound('GET', '/dead-letters/replay'));
      expect(httpShape(await app.inject({ method: 'OPTIONS', url: '/dead-letters' }))).toEqual(routeNotFound('OPTIONS', '/dead-letters'));
    });

    it('matches paths strictly: a trailing slash or other case is 404', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/dead-letters/' }))).toEqual(routeNotFound('GET', '/dead-letters/'));
      expect(httpShape(await app.inject({ method: 'GET', url: '/Dead-Letters' }))).toEqual(routeNotFound('GET', '/Dead-Letters'));
    });

    it('answers HEAD on a GET route with the same status and Content-Type and no body', async () => {
      expect(httpShape(await app.inject({ method: 'HEAD', url: '/dead-letters' }))).toEqual({ status: 200, contentType: JSON_CONTENT_TYPE, body: '' });
    });

    it('sends no X-Powered-By header', async () => {
      expect((await app.inject({ method: 'GET', url: '/health' })).headers['x-powered-by']).toBeUndefined();
    });

    it('answers a 204 with no body and no Content-Type', async () => {
      // The fake discards nothing, so ask for one that exists through a fake that says it did.
      const discarding = await createTestApp(buildApp({ serviceName: 'ops-api', ops: { ...ops, discard: async () => true } }));
      const res = await discarding.inject({ method: 'DELETE', url: '/dead-letters/orders.dlq/1', headers: operator });
      expect(httpShape(res)).toEqual({ status: 204, contentType: undefined, body: '' });
      await discarding.close();
    });
  });

  describe('request bodies (Fastify default parsers)', () => {
    const replay = '/dead-letters/replay';

    it('answers malformed JSON with 400 FST_ERR_CTP_INVALID_JSON_BODY', async () => {
      const res = await app.inject({ method: 'POST', url: replay, headers: { ...operator, 'content-type': 'application/json' }, payload: '{bad' });
      expect(httpShape(res)).toEqual(
        jsonShape(400, { statusCode: 400, code: 'FST_ERR_CTP_INVALID_JSON_BODY', error: 'Bad Request', message: "Body is not valid JSON but content-type is set to 'application/json'" }),
      );
    });

    it('answers an empty JSON body with 400 FST_ERR_CTP_EMPTY_JSON_BODY', async () => {
      const res = await app.inject({ method: 'POST', url: replay, headers: { ...operator, 'content-type': 'application/json' }, payload: '' });
      expect(httpShape(res)).toEqual(
        jsonShape(400, { statusCode: 400, code: 'FST_ERR_CTP_EMPTY_JSON_BODY', error: 'Bad Request', message: "Body cannot be empty when content-type is set to 'application/json'" }),
      );
    });

    it('reaches the route with no body and no Content-Type, or with a text/plain body', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: replay, headers: operator }))).toEqual(jsonShape(200, replayed));
      expect(httpShape(await app.inject({ method: 'POST', url: replay, headers: { ...operator, 'content-type': 'text/plain' }, payload: 'x' }))).toEqual(
        jsonShape(200, replayed),
      );
    });

    it('answers an unsupported content type with 415', async () => {
      const res = await app.inject({ method: 'POST', url: replay, headers: { ...operator, 'content-type': 'application/xml' }, payload: '<x/>' });
      expect(httpShape(res)).toEqual(
        jsonShape(415, { statusCode: 415, code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE', error: 'Unsupported Media Type', message: 'Unsupported Media Type' }),
      );
    });
  });

  describe('errors', () => {
    it('answers a validation failure with the route-specific error', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/audit?limit=0' }))).toEqual(jsonShape(400, { error: 'invalid_query' }));
    });

    it('answers a thrown error with 500 and its message', async () => {
      expect(httpShape(await app.inject({ method: 'GET', url: '/stats' }))).toEqual(internalError('rabbitmq unreachable'));
    });
  });

  describe('the order of checks, and the outcomes', () => {
    it('asks for the operator before it looks at the query, the params or the queue', async () => {
      expect(httpShape(await picky.inject({ method: 'POST', url: '/dead-letters/replay?queue=' }))).toEqual(needOperator);
      expect(httpShape(await picky.inject({ method: 'POST', url: '/dead-letters/nope/1/replay' }))).toEqual(needOperator);
      expect(httpShape(await picky.inject({ method: 'DELETE', url: '/dead-letters/nope/1' }))).toEqual(needOperator);
      expect(httpShape(await picky.inject({ method: 'POST', url: '/dead-letters/replay', headers: { 'x-operator-id': '   ' } }))).toEqual(needOperator);
    });

    it('checks the query before the queue', async () => {
      expect(httpShape(await picky.inject({ method: 'POST', url: '/dead-letters/replay?queue=', headers: operator }))).toEqual(jsonShape(400, { error: 'invalid_query' }));
      expect(httpShape(await picky.inject({ method: 'GET', url: '/dead-letters?queue=' }))).toEqual(jsonShape(400, { error: 'invalid_query' }));
    });

    it('answers 404 for a queue it does not know', async () => {
      const unknownQueue = jsonShape(404, { error: 'unknown_queue' });
      expect(httpShape(await picky.inject({ method: 'GET', url: '/dead-letters?queue=nope' }))).toEqual(unknownQueue);
      expect(httpShape(await picky.inject({ method: 'POST', url: '/dead-letters/replay?queue=nope', headers: operator }))).toEqual(unknownQueue);
      expect(httpShape(await picky.inject({ method: 'POST', url: '/dead-letters/nope/1/replay', headers: operator }))).toEqual(unknownQueue);
    });

    it('answers 404 for a missing dead letter, and 409 with the outcome for a refused replay', async () => {
      const notFound = jsonShape(404, { error: 'dead_letter_not_found' });
      expect(httpShape(await picky.inject({ method: 'POST', url: '/dead-letters/orders.dlq/missing/replay', headers: operator }))).toEqual(notFound);
      expect(httpShape(await picky.inject({ method: 'DELETE', url: '/dead-letters/orders.dlq/missing', headers: operator }))).toEqual(notFound);
      expect(httpShape(await picky.inject({ method: 'POST', url: '/dead-letters/orders.dlq/refused/replay', headers: operator }))).toEqual(
        jsonShape(409, { replayed: 0, refused: 1, results: [refusal] }),
      );
    });
  });

  describe('an empty path segment', () => {
    it('reaches the route, which answers its own 400: the operator first, then invalid_params', async () => {
      expect(httpShape(await app.inject({ method: 'POST', url: '/dead-letters//1/replay' }))).toEqual(
        jsonShape(400, { error: 'operator_required', message: 'Send the operator as the x-operator-id header' }),
      );
      expect(httpShape(await app.inject({ method: 'POST', url: '/dead-letters//1/replay', headers: operator }))).toEqual(jsonShape(400, { error: 'invalid_params' }));
      expect(httpShape(await app.inject({ method: 'DELETE', url: '/dead-letters/orders.dlq/', headers: operator }))).toEqual(jsonShape(400, { error: 'invalid_params' }));
    });
  });
});

import { createTestApp, httpShape, JSON_CONTENT_TYPE, jsonShape, routeNotFound } from '@dop/testing';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';

// Characterization tests: the HTTP behaviour Fastify had, now the parity oracle the NestJS app must keep
// (docs/design/nestjs-migration.md, section 3.3). Only the app builder changed when the service moved to Nest.
const app = await createTestApp(buildApp({ serviceName: 'notification-service' }));
afterAll(() => app.close());

describe('notification-service HTTP behaviour', () => {
  it('answers GET /health', async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/health' }))).toEqual(jsonShape(200, { status: 'ok', service: 'notification-service' }));
  });

  it('answers 404 with the route in the body for an unmatched path', async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/nope' }))).toEqual(routeNotFound('GET', '/nope'));
  });

  it('answers 404 for an unmatched method on a known path, OPTIONS included', async () => {
    expect(httpShape(await app.inject({ method: 'POST', url: '/health' }))).toEqual(routeNotFound('POST', '/health'));
    expect(httpShape(await app.inject({ method: 'OPTIONS', url: '/health' }))).toEqual(routeNotFound('OPTIONS', '/health'));
  });

  it('matches paths strictly: a trailing slash or other case is 404', async () => {
    expect(httpShape(await app.inject({ method: 'GET', url: '/health/' }))).toEqual(routeNotFound('GET', '/health/'));
    expect(httpShape(await app.inject({ method: 'GET', url: '/HEALTH' }))).toEqual(routeNotFound('GET', '/HEALTH'));
  });

  it('answers HEAD on a GET route with the same status and Content-Type and no body', async () => {
    expect(httpShape(await app.inject({ method: 'HEAD', url: '/health' }))).toEqual({ status: 200, contentType: JSON_CONTENT_TYPE, body: '' });
  });

  it('sends no X-Powered-By header', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).headers['x-powered-by']).toBeUndefined();
  });
});

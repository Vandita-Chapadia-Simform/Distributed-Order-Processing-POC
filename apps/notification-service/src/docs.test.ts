import { undocumentedRoutes } from '@dop/docs';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';

describe('notification-service API docs', () => {
  it('describes every route the service registers, and serves them', async () => {
    const app = buildApp({ serviceName: 'notification-service' });
    await app.ready();
    expect(undocumentedRoutes(app, 'notification-service')).toEqual([]);
    expect(Object.keys((await app.inject({ method: 'GET', url: '/openapi.json' })).json().paths)).toEqual(['/health']);
    expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(200);
    await app.close();
  });
});

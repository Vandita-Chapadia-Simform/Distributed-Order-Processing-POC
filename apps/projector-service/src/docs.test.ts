import { undocumentedRoutes } from '@dop/docs';
import type { Pool } from '@dop/db';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';

describe('projector-service API docs', () => {
  it('describes every route the service registers, and serves them', async () => {
    const app = buildApp({ serviceName: 'projector-service', pool: {} as Pool });
    await app.ready();
    expect(undocumentedRoutes(app, 'projector-service')).toEqual([]);
    expect(Object.keys((await app.inject({ method: 'GET', url: '/openapi.json' })).json().paths)).toContain('/orders/{id}/timeline');
    expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(200);
    await app.close();
  });
});

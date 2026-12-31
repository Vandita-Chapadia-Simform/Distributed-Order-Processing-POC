import type { Pool } from '@dop/db';
import { undocumentedRoutes } from '@dop/docs';
import { createTestApp } from '@dop/testing';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';

describe('inventory-service API docs', () => {
  it('describes every route the service registers, and serves them', async () => {
    const app = await createTestApp(buildApp({ serviceName: 'inventory-service', pool: {} as Pool }));
    expect(undocumentedRoutes(app.app, 'inventory-service')).toEqual([]);
    expect(Object.keys((await app.inject({ method: 'GET', url: '/openapi.json' })).json().paths)).toEqual(['/health', '/stock', '/stock/{sku}', '/orders/{id}/reservation']);
    expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(200);
    await app.close();
  });
});

import type { Pool } from '@dop/db';
import { undocumentedRoutes } from '@dop/docs';
import { createTestApp } from '@dop/testing';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';

describe('payment-service API docs', () => {
  it('describes every route the service registers, and serves them', async () => {
    const app = await createTestApp(buildApp({ serviceName: 'payment-service', pool: {} as Pool }));
    expect(undocumentedRoutes(app.app, 'payment-service')).toEqual([]);
    expect(Object.keys((await app.inject({ method: 'GET', url: '/openapi.json' })).json().paths)).toEqual(['/health', '/payments', '/orders/{id}/payments']);
    expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(200);
    await app.close();
  });
});

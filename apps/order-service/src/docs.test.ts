import { undocumentedRoutes } from '@dop/docs';
import { createTestApp } from '@dop/testing';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';

describe('order-service API docs', () => {
  it('describes every route the service registers, and serves them', async () => {
    const app = await createTestApp(buildApp({ serviceName: 'order-service', placeOrder: async () => ({ orderId: '' }), cancelOrder: async () => ({ orderId: '' }), readEvents: async () => [] }));
    expect(undocumentedRoutes(app.app, 'order-service')).toEqual([]);
    const doc = (await app.inject({ method: 'GET', url: '/openapi.json' })).json();
    expect(Object.keys(doc.paths)).toContain('/orders');
    expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(200);
    await app.close();
  });
});

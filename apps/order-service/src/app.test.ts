import { healthResponseSchema } from '@dop/contracts';
import { createTestApp } from '@dop/testing';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';

describe('order-service health', () => {
  it('answers GET /health with a valid health response', async () => {
    const app = await createTestApp(buildApp({ serviceName: 'order-service' }));
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(healthResponseSchema.parse(res.json())).toEqual({ status: 'ok', service: 'order-service' });
    await app.close();
  });
});

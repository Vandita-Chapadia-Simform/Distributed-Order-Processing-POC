import { undocumentedRoutes } from '@dop/docs';
import type { Pool } from '@dop/db';
import { createTestApp } from '@dop/testing';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';

describe('projector-service API docs', () => {
  it('describes every route the service registers, and serves them', async () => {
    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: {} as Pool }));
    expect(undocumentedRoutes(app.app, 'projector-service')).toEqual([]);
    const paths = Object.keys((await app.inject({ method: 'GET', url: '/openapi.json' })).json().paths);
    expect(paths).toContain('/orders/{id}/timeline');
    expect(paths).toContain('/admin/read-models/{name}/rebuild');
    expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(200);
    await app.close();
  });
});

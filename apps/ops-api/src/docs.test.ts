import { undocumentedRoutes } from '@dop/docs';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';
import type { Ops } from './ops';

describe('ops-api API docs', () => {
  it('describes every route the service registers, and serves them', async () => {
    const app = buildApp({ serviceName: 'ops-api', ops: {} as Ops });
    await app.ready();
    expect(undocumentedRoutes(app, 'ops-api')).toEqual([]);
    expect(Object.keys((await app.inject({ method: 'GET', url: '/openapi.json' })).json().paths)).toContain('/dead-letters/{queue}/{id}/replay');
    expect((await app.inject({ method: 'GET', url: '/docs' })).statusCode).toBe(200);
    await app.close();
  });
});

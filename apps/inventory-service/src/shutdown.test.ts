import type { Pool } from '@dop/db';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app';
import type { RunningInventory } from './inventory';

describe('inventory-service shutdown', () => {
  it('stops the runtime, then closes HTTP, then ends the pool (plan section 2.4)', async () => {
    const steps: string[] = [];
    const inventory: RunningInventory = { stop: async () => void steps.push('runtime stopped') };
    const pool = { end: async () => void steps.push('pool ended') } as unknown as Pool;

    const app = await buildApp({ serviceName: 'inventory-service', runtime: { inventory, pool } });
    await app.listen(0, '127.0.0.1');
    app.getHttpServer().on('close', () => steps.push('http closed'));
    await app.close();

    expect(steps).toEqual(['runtime stopped', 'http closed', 'pool ended']);
  });

  it('owns nothing to close when built without a runtime, as the HTTP tests build it', async () => {
    const app = await buildApp({ serviceName: 'inventory-service' });
    await app.init();
    await expect(app.close()).resolves.toBeUndefined();
  });
});

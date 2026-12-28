import type { Pool } from '@dop/db';
import { describe, expect, it } from 'vitest';
import { buildApp, type ProjectorRuntime } from './app';
import type { RunningProjector } from './projection';

describe('projector-service shutdown', () => {
  it('stops the projectors together, then closes HTTP, then ends the pool and both Redis connections (plan section 2.4)', async () => {
    const steps: string[] = [];
    let analyticsStopping!: () => void;
    const analyticsStarted = new Promise<void>((resolve) => (analyticsStopping = resolve));
    const runtime: ProjectorRuntime = {
      projectors: [
        // Waits for the other projector's stop to begin: stopping them one after the other would hang here.
        { stop: async () => void (await analyticsStarted, steps.push('summary stopped')) },
        { stop: async () => void (analyticsStopping(), steps.push('analytics stopped')) },
      ],
      pool: { end: async () => void steps.push('pool ended') },
      redis: { disconnect: () => void steps.push('redis disconnected') },
      analyticsRedis: { disconnect: () => void steps.push('analytics redis disconnected') },
    };

    const app = await buildApp({ serviceName: 'projector-service', runtime });
    await app.listen(0, '127.0.0.1');
    app.getHttpServer().on('close', () => steps.push('http closed'));
    await app.close();

    expect(steps).toEqual(['analytics stopped', 'summary stopped', 'http closed', 'pool ended', 'redis disconnected', 'analytics redis disconnected']);
  });

  it('closes nothing it was only given to read from, as the HTTP and integration tests build it', async () => {
    const closed: string[] = [];
    const pool = { end: async () => void closed.push('pool') } as unknown as Pool;
    const projector = { name: 'summary', stop: async () => void closed.push('projector') } as unknown as RunningProjector;
    const app = await buildApp({ serviceName: 'projector-service', pool, projectors: [projector] });
    await app.init();
    await app.close();
    expect(closed).toEqual([]);
  });
});

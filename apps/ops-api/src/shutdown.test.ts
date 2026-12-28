import { describe, expect, it } from 'vitest';
import { buildApp, type OpsRuntime } from './app';
import type { Ops } from './ops';

describe('ops-api shutdown', () => {
  it('closes HTTP first, then ops, RabbitMQ and both Redis connections (plan section 2.4)', async () => {
    const steps: string[] = [];
    const runtime: OpsRuntime = {
      ops: { close: async () => void steps.push('ops closed') },
      rabbit: { close: async () => void steps.push('rabbit closed') },
      redis: { disconnect: () => void steps.push('redis disconnected') },
      bullConnection: { disconnect: () => void steps.push('bull redis disconnected') },
    };

    const app = await buildApp({ serviceName: 'ops-api', runtime });
    await app.listen(0, '127.0.0.1');
    app.getHttpServer().on('close', () => steps.push('http closed'));
    await app.close();

    expect(steps).toEqual(['http closed', 'ops closed', 'rabbit closed', 'redis disconnected', 'bull redis disconnected']);
  });

  it('closes nothing it was only given to serve, as the HTTP and integration tests build it', async () => {
    const closed: string[] = [];
    const ops = { close: async () => void closed.push('ops') } as unknown as Ops;
    const app = await buildApp({ serviceName: 'ops-api', ops });
    await app.init();
    await app.close();
    expect(closed).toEqual([]);
  });
});

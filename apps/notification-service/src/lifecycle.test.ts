import type { Pool } from '@dop/db';
import { describe, expect, it } from 'vitest';
import { buildApp, type NotificationRuntime } from './app';

describe('notification-service shutdown', () => {
  it('stops the notifier, worker and queue, then closes HTTP, then ends the pool and both Redis connections (plan section 2.4)', async () => {
    const steps: string[] = [];
    const step = (name: string) => async () => void steps.push(name);
    const runtime: NotificationRuntime = {
      notifier: { stop: step('notifier stopped'), done: new Promise(() => undefined) },
      worker: { close: step('worker closed') },
      queue: { close: step('queue closed') },
      pool: { end: step('pool ended') } as unknown as Pool,
      streamRedis: { disconnect: () => void steps.push('stream redis disconnected') },
      bullConnection: { disconnect: () => void steps.push('bull redis disconnected') },
    };

    const app = await buildApp({ serviceName: 'notification-service', runtime });
    await app.listen(0, '127.0.0.1');
    app.getHttpServer().on('close', () => steps.push('http closed'));
    await app.close();

    expect(steps).toEqual([
      'notifier stopped',
      'worker closed',
      'queue closed',
      'http closed',
      'pool ended',
      'stream redis disconnected',
      'bull redis disconnected',
    ]);
  });

  it('owns nothing to close when built without a runtime, as the HTTP tests build it', async () => {
    const app = await buildApp({ serviceName: 'notification-service' });
    await app.init();
    await expect(app.close()).resolves.toBeUndefined();
  });
});

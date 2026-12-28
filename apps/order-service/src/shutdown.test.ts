import { describe, expect, it } from 'vitest';
import { buildApp, type OrderServiceRuntime } from './app';

describe('order-service shutdown', () => {
  it('stops the runtime, then closes HTTP, then ends the pool and both Redis connections (plan section 2.4)', async () => {
    const steps: string[] = [];
    const runtime: OrderServiceRuntime = {
      order: { stop: async () => void steps.push('runtime stopped') },
      pool: { end: async () => void steps.push('pool ended') },
      redis: { disconnect: () => void steps.push('redis disconnected') },
      bullConnection: { disconnect: () => void steps.push('bull redis disconnected') },
    };

    const app = await buildApp({ serviceName: 'order-service', runtime });
    await app.listen(0, '127.0.0.1');
    app.getHttpServer().on('close', () => steps.push('http closed'));
    await app.close();

    expect(steps).toEqual(['runtime stopped', 'http closed', 'pool ended', 'redis disconnected', 'bull redis disconnected']);
  });

  it('owns nothing to close when built without a runtime, as the HTTP and integration tests build it', async () => {
    const app = await buildApp({ serviceName: 'order-service', placeOrder: async () => ({ orderId: 'x' }) });
    await app.init();
    await expect(app.close()).resolves.toBeUndefined();
  });
});

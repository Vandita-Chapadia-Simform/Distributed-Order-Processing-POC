import { Inject, Injectable, type OnApplicationShutdown, type OnModuleDestroy } from '@nestjs/common';
import type { OrderServiceRuntime } from './app';
import { RUNTIME } from './tokens';

/**
 * Keeps today's shutdown order (docs/design/nestjs-migration.md, section 2.4): the runtime (outbox relay, reply
 * consumer, Payment deadline worker) stops before the HTTP server closes (`onModuleDestroy`); the pool and both Redis
 * connections after it (`onApplicationShutdown`).
 */
@Injectable()
export class OrderLifecycle implements OnModuleDestroy, OnApplicationShutdown {
  constructor(@Inject(RUNTIME) private readonly runtime: OrderServiceRuntime) {}

  async onModuleDestroy(): Promise<void> {
    await this.runtime.order.stop();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.runtime.pool.end();
    this.runtime.redis.disconnect();
    this.runtime.bullConnection.disconnect();
  }
}

import { Inject, Injectable, type OnApplicationShutdown, type OnModuleDestroy } from '@nestjs/common';
import type { NotificationRuntime } from './app';
import { RUNTIME } from './tokens';

/**
 * Keeps today's shutdown order (docs/design/nestjs-migration.md, section 2.4): the notifier, the BullMQ worker and
 * the queue close, in that order, before the HTTP server closes (`onModuleDestroy`); the pool and both Redis
 * connections after it (`onApplicationShutdown`).
 */
@Injectable()
export class NotificationLifecycle implements OnModuleDestroy, OnApplicationShutdown {
  constructor(@Inject(RUNTIME) private readonly runtime: NotificationRuntime) {}

  async onModuleDestroy(): Promise<void> {
    await this.runtime.notifier.stop();
    await this.runtime.worker.close();
    await this.runtime.queue.close();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.runtime.pool.end();
    this.runtime.streamRedis.disconnect();
    this.runtime.bullConnection.disconnect();
  }
}

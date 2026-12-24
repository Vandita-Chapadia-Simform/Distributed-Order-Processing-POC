import type { Pool } from '@dop/db';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleDestroy } from '@nestjs/common';
import type { NotificationRuntime } from './app';
import type { RunningNotifier } from './notifier';
import { BULL_CONNECTION, EMAIL_QUEUE, EMAIL_WORKER, NOTIFIER, POOL, STREAM_REDIS } from './tokens';

/**
 * Keeps today's shutdown order (docs/design/nestjs-migration.md, section 2.4): the notifier, the BullMQ worker and
 * the queue close, in that order, before the HTTP server closes (`onModuleDestroy`); the pool and both Redis
 * connections after it (`onApplicationShutdown`).
 */
@Injectable()
export class NotificationLifecycle implements OnModuleDestroy, OnApplicationShutdown {
  constructor(
    @Inject(NOTIFIER) private readonly notifier: RunningNotifier,
    @Inject(EMAIL_WORKER) private readonly worker: NotificationRuntime['worker'],
    @Inject(EMAIL_QUEUE) private readonly queue: NotificationRuntime['queue'],
    @Inject(POOL) private readonly pool: Pool,
    @Inject(STREAM_REDIS) private readonly streamRedis: NotificationRuntime['streamRedis'],
    @Inject(BULL_CONNECTION) private readonly bullConnection: NotificationRuntime['bullConnection'],
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.notifier.stop();
    await this.worker.close();
    await this.queue.close();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
    this.streamRedis.disconnect();
    this.bullConnection.disconnect();
  }
}

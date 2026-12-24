import { Inject, Injectable, type OnApplicationShutdown, type OnModuleDestroy } from '@nestjs/common';
import type { ProjectorRuntime } from './app';
import { RUNTIME } from './tokens';

/**
 * Keeps today's shutdown order (docs/design/nestjs-migration.md, section 2.4): every projector stops, together,
 * before the HTTP server closes (`onModuleDestroy`); the pool and both Redis connections after it
 * (`onApplicationShutdown`).
 */
@Injectable()
export class ProjectorLifecycle implements OnModuleDestroy, OnApplicationShutdown {
  constructor(@Inject(RUNTIME) private readonly runtime: ProjectorRuntime) {}

  async onModuleDestroy(): Promise<void> {
    await Promise.all(this.runtime.projectors.map((p) => p.stop()));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.runtime.pool.end();
    this.runtime.redis.disconnect();
    this.runtime.analyticsRedis.disconnect();
  }
}

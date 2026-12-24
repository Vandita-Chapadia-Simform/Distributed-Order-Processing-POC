import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import type { OpsRuntime } from './app';
import { RUNTIME } from './tokens';

/**
 * Keeps today's shutdown order (docs/design/nestjs-migration.md, section 2.4): ops-api closes HTTP first, so all of
 * its cleanup runs after it (`onApplicationShutdown`): ops, then RabbitMQ, then both Redis connections.
 */
@Injectable()
export class OpsLifecycle implements OnApplicationShutdown {
  constructor(@Inject(RUNTIME) private readonly runtime: OpsRuntime) {}

  async onApplicationShutdown(): Promise<void> {
    await this.runtime.ops.close();
    await this.runtime.rabbit.close();
    this.runtime.redis.disconnect();
    this.runtime.bullConnection.disconnect();
  }
}

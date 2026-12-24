import type { Pool } from '@dop/db';
import { Inject, Injectable, type OnApplicationShutdown, type OnModuleDestroy } from '@nestjs/common';
import type { RunningInventory } from './inventory';
import { INVENTORY, POOL } from './tokens';

/**
 * Keeps today's shutdown order (docs/design/nestjs-migration.md, section 2.4): the runtime stops before the HTTP
 * server closes (`onModuleDestroy`), the pool ends after it (`onApplicationShutdown`).
 */
@Injectable()
export class InventoryLifecycle implements OnModuleDestroy, OnApplicationShutdown {
  constructor(
    @Inject(INVENTORY) private readonly inventory: RunningInventory,
    @Inject(POOL) private readonly pool: Pool,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.inventory.stop();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}

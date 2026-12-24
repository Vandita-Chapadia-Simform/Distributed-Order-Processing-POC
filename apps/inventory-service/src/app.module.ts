import type { Pool } from '@dop/db';
import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import { HealthController } from './health.controller';
import type { RunningInventory } from './inventory';
import { InventoryLifecycle } from './lifecycle';
import { INVENTORY, POOL, SERVICE_NAME } from './tokens';

export interface AppOptions {
  serviceName: string;
  /** The running consumer and relay; stopped first on shutdown. Tests of the HTTP surface leave it out. */
  inventory?: RunningInventory;
  /** Ended last on shutdown, after the HTTP server closes. */
  pool?: Pool;
}

@Module({})
export class AppModule {
  static register({ serviceName, inventory, pool }: AppOptions): DynamicModule {
    const providers: Provider[] = [{ provide: SERVICE_NAME, useValue: serviceName }];
    if (inventory && pool) providers.push({ provide: INVENTORY, useValue: inventory }, { provide: POOL, useValue: pool }, InventoryLifecycle);
    return { module: AppModule, controllers: [HealthController], providers };
  }
}

import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import type { AppOptions } from './app';
import { HealthController } from './health.controller';
import { InventoryLifecycle } from './lifecycle';
import { INVENTORY, POOL, SERVICE_NAME } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, runtime }: AppOptions): DynamicModule {
    const providers: Provider[] = [{ provide: SERVICE_NAME, useValue: serviceName }];
    if (runtime) {
      providers.push({ provide: INVENTORY, useValue: runtime.inventory }, { provide: POOL, useValue: runtime.pool }, InventoryLifecycle);
    }
    return { module: AppModule, controllers: [HealthController], providers };
  }
}

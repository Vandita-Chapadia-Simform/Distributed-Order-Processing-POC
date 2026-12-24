import { Module, type DynamicModule, type Provider, type Type } from '@nestjs/common';
import type { AppOptions } from './app';
import { CustomersController } from './customers.controller';
import { HealthController } from './health.controller';
import { ProjectorLifecycle } from './lifecycle';
import { OrdersController } from './orders.controller';
import { ReadModelsController } from './read-models.controller';
import { POOL, PROJECTORS, RUNTIME, SERVICE_NAME } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, pool, projectors = [], runtime }: AppOptions): DynamicModule {
    const providers: Provider[] = [
      { provide: SERVICE_NAME, useValue: serviceName },
      { provide: PROJECTORS, useValue: projectors },
    ];
    const controllers: Type[] = [HealthController, ReadModelsController];
    // The read routes exist only with a database to read, as under Fastify: without one they are unmatched (404).
    if (pool) {
      providers.push({ provide: POOL, useValue: pool });
      controllers.push(CustomersController, OrdersController);
    }
    if (runtime) providers.push({ provide: RUNTIME, useValue: runtime }, ProjectorLifecycle);
    return { module: AppModule, controllers, providers };
  }
}

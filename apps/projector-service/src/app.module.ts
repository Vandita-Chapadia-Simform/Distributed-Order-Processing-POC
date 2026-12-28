import { serviceModule } from '@dop/http';
import { Module, type DynamicModule } from '@nestjs/common';
import type { AppOptions } from './app';
import { CustomersController } from './customers.controller';
import { HealthController } from './health.controller';
import { OrdersController } from './orders.controller';
import { ReadModelsController } from './read-models.controller';
import { POOL, PROJECTORS } from './tokens';
import { shutdownPlan } from './shutdown';

@Module({})
export class AppModule {
  static register({ serviceName, pool, projectors = [], runtime }: AppOptions): DynamicModule {
    return serviceModule(AppModule, {
      serviceName,
      health: HealthController,
      controllers: [ReadModelsController],
      providers: [{ provide: PROJECTORS, useValue: projectors }],
      // The read routes exist only with a database to read, as under Fastify: without one they are unmatched (404).
      routes: [{ provide: POOL, useValue: pool, controllers: [CustomersController, OrdersController] }],
      shutdown: runtime && shutdownPlan(runtime),
    });
  }
}

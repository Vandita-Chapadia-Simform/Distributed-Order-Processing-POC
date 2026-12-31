import { serviceModule } from '@dop/http';
import { Module, type DynamicModule } from '@nestjs/common';
import type { AppOptions } from './app';
import { OrdersController } from './orders.controller';
import { PaymentsController } from './payments.controller';
import { shutdownPlan } from './shutdown';
import { POOL } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, pool, runtime }: AppOptions): DynamicModule {
    return serviceModule(AppModule, {
      serviceName,
      // The read routes exist only with a database to read: without one they are unmatched (404).
      routes: [{ provide: POOL, useValue: pool, controllers: [OrdersController, PaymentsController] }],
      shutdown: runtime && shutdownPlan(runtime),
    });
  }
}

import { serviceModule } from '@dop/http';
import { Module, type DynamicModule } from '@nestjs/common';
import type { AppOptions } from './app';
import { EmailsController } from './emails.controller';
import { HealthController } from './health.controller';
import { OrdersController } from './orders.controller';
import { shutdownPlan } from './shutdown';
import { NOTIFIER, POOL } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, pool, notifier, runtime }: AppOptions): DynamicModule {
    return serviceModule(AppModule, {
      serviceName,
      health: HealthController,
      // Without a consumer (as the HTTP tests build it) there is nothing to be stuck.
      providers: [{ provide: NOTIFIER, useValue: notifier ?? { stuck: () => undefined } }],
      // The read routes exist only with a database to read: without one they are unmatched (404).
      routes: [{ provide: POOL, useValue: pool, controllers: [EmailsController, OrdersController] }],
      shutdown: runtime && shutdownPlan(runtime),
    });
  }
}

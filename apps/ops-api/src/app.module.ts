import { serviceModule } from '@dop/http';
import { Module, type DynamicModule } from '@nestjs/common';
import type { AppOptions } from './app';
import { DeadLettersController } from './dead-letters.controller';
import { ReportsController } from './reports.controller';
import { OPS } from './tokens';
import { shutdownPlan } from './shutdown';

@Module({})
export class AppModule {
  static register({ serviceName, ops, runtime }: AppOptions): DynamicModule {
    return serviceModule(AppModule, {
      serviceName,
      // The Operator's routes exist only with ops to serve them, as under Fastify: without, only /health.
      routes: [{ provide: OPS, useValue: ops, controllers: [DeadLettersController, ReportsController] }],
      shutdown: runtime && shutdownPlan(runtime),
    });
  }
}

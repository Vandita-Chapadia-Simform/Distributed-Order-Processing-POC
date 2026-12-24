import { Module, type DynamicModule, type Provider, type Type } from '@nestjs/common';
import type { AppOptions } from './app';
import { DeadLettersController } from './dead-letters.controller';
import { HealthController } from './health.controller';
import { OpsLifecycle } from './lifecycle';
import { ReportsController } from './reports.controller';
import { OPS, RUNTIME, SERVICE_NAME } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, ops, runtime }: AppOptions): DynamicModule {
    const providers: Provider[] = [{ provide: SERVICE_NAME, useValue: serviceName }];
    const controllers: Type[] = [HealthController];
    // The Operator's routes exist only with ops to serve them, as under Fastify: without, only /health.
    if (ops) {
      providers.push({ provide: OPS, useValue: ops });
      controllers.push(DeadLettersController, ReportsController);
    }
    if (runtime) providers.push({ provide: RUNTIME, useValue: runtime }, OpsLifecycle);
    return { module: AppModule, controllers, providers };
  }
}

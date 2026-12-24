import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import type { AppOptions } from './app';
import { HealthController } from './health.controller';
import { PaymentLifecycle } from './lifecycle';
import { PAYMENT, POOL, SERVICE_NAME } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, runtime }: AppOptions): DynamicModule {
    const providers: Provider[] = [{ provide: SERVICE_NAME, useValue: serviceName }];
    if (runtime) {
      providers.push({ provide: PAYMENT, useValue: runtime.payment }, { provide: POOL, useValue: runtime.pool }, PaymentLifecycle);
    }
    return { module: AppModule, controllers: [HealthController], providers };
  }
}

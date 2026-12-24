import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import type { AppOptions } from './app';
import { HealthController } from './health.controller';
import { NotificationLifecycle } from './lifecycle';
import { RUNTIME, SERVICE_NAME } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, runtime }: AppOptions): DynamicModule {
    const providers: Provider[] = [{ provide: SERVICE_NAME, useValue: serviceName }];
    if (runtime) providers.push({ provide: RUNTIME, useValue: runtime }, NotificationLifecycle);
    return { module: AppModule, controllers: [HealthController], providers };
  }
}

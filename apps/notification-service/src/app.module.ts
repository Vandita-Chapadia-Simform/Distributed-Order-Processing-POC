import { Module, type DynamicModule, type Provider } from '@nestjs/common';
import type { AppOptions } from './app';
import { HealthController } from './health.controller';
import { NotificationLifecycle } from './lifecycle';
import { BULL_CONNECTION, EMAIL_QUEUE, EMAIL_WORKER, NOTIFIER, POOL, SERVICE_NAME, STREAM_REDIS } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, runtime }: AppOptions): DynamicModule {
    const providers: Provider[] = [{ provide: SERVICE_NAME, useValue: serviceName }];
    if (runtime) {
      providers.push(
        { provide: NOTIFIER, useValue: runtime.notifier },
        { provide: EMAIL_WORKER, useValue: runtime.worker },
        { provide: EMAIL_QUEUE, useValue: runtime.queue },
        { provide: POOL, useValue: runtime.pool },
        { provide: STREAM_REDIS, useValue: runtime.streamRedis },
        { provide: BULL_CONNECTION, useValue: runtime.bullConnection },
        NotificationLifecycle,
      );
    }
    return { module: AppModule, controllers: [HealthController], providers };
  }
}

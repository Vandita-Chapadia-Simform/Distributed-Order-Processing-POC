import { serviceModule } from '@dop/http';
import { Module, type DynamicModule } from '@nestjs/common';
import type { AppOptions } from './app';
import { shutdownPlan } from './shutdown';

@Module({})
export class AppModule {
  static register({ serviceName, runtime }: AppOptions): DynamicModule {
    return serviceModule(AppModule, {
      serviceName,
      shutdown: runtime && shutdownPlan(runtime),
    });
  }
}

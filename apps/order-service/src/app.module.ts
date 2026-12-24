import { Module, type DynamicModule, type Provider, type Type } from '@nestjs/common';
import type { AppOptions } from './app';
import { CancelOrderController } from './cancel-order.controller';
import { HealthController } from './health.controller';
import { OrderLifecycle } from './lifecycle';
import { OrderEventsController } from './order-events.controller';
import { PlaceOrderController } from './place-order.controller';
import { CANCEL_ORDER, PLACE_ORDER, READ_EVENTS, RUNTIME, SERVICE_NAME } from './tokens';

@Module({})
export class AppModule {
  static register({ serviceName, placeOrder, cancelOrder, readEvents, runtime }: AppOptions): DynamicModule {
    const providers: Provider[] = [{ provide: SERVICE_NAME, useValue: serviceName }];
    const controllers: Type[] = [HealthController];
    // Each route exists only with its use case, as under Fastify: without one it is unmatched (404).
    if (placeOrder) {
      providers.push({ provide: PLACE_ORDER, useValue: placeOrder });
      controllers.push(PlaceOrderController);
    }
    if (cancelOrder) {
      providers.push({ provide: CANCEL_ORDER, useValue: cancelOrder });
      controllers.push(CancelOrderController);
    }
    if (readEvents) {
      providers.push({ provide: READ_EVENTS, useValue: readEvents });
      controllers.push(OrderEventsController);
    }
    if (runtime) providers.push({ provide: RUNTIME, useValue: runtime }, OrderLifecycle);
    return { module: AppModule, controllers, providers };
  }
}

import { serviceModule } from '@dop/http';
import { Module, type DynamicModule } from '@nestjs/common';
import type { AppOptions } from './app';
import { CancelOrderController } from './cancel-order.controller';
import { OrderEventsController } from './order-events.controller';
import { PlaceOrderController } from './place-order.controller';
import { CANCEL_ORDER, PLACE_ORDER, READ_EVENTS } from './tokens';
import { shutdownPlan } from './shutdown';

@Module({})
export class AppModule {
  static register({ serviceName, placeOrder, cancelOrder, readEvents, runtime }: AppOptions): DynamicModule {
    return serviceModule(AppModule, {
      serviceName,
      // Each route exists only with its use case, as under Fastify: without one it is unmatched (404).
      routes: [
        { provide: PLACE_ORDER, useValue: placeOrder, controllers: [PlaceOrderController] },
        { provide: CANCEL_ORDER, useValue: cancelOrder, controllers: [CancelOrderController] },
        { provide: READ_EVENTS, useValue: readEvents, controllers: [OrderEventsController] },
      ],
      shutdown: runtime && shutdownPlan(runtime),
    });
  }
}

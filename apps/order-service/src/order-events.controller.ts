import type { OrderEventsResponse } from '@dop/contracts';
import { ReplyError } from '@dop/http';
import { Controller, Get, Inject, Param } from '@nestjs/common';
import type { ReadEvents } from './eventstore';
import { orderIdParam, type OrderIdParams } from './order-id';
import { READ_EVENTS } from './tokens';

/** An order's raw event stream, for an Operator looking into its history. */
@Controller('admin/orders')
export class OrderEventsController {
  constructor(@Inject(READ_EVENTS) private readonly readEvents: ReadEvents) {}

  @Get('{:id}/events')
  async events(@Param(orderIdParam) { id }: OrderIdParams): Promise<OrderEventsResponse> {
    const events = await this.readEvents(id);
    if (events.length === 0) throw new ReplyError(404, { error: 'not_found', message: 'No such order' });
    return { orderId: id, events };
  }
}

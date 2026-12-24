import type { EventEnvelope, OrderEventsResponse } from '@dop/contracts';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Param } from '@nestjs/common';
import { z } from 'zod';
import { READ_EVENTS } from './tokens';

const idParam = z.object({ id: z.uuid() });

/** An order's raw event stream, for an Operator looking into its history. */
@Controller('admin/orders')
export class OrderEventsController {
  constructor(@Inject(READ_EVENTS) private readonly readEvents: (orderId: string) => Promise<EventEnvelope[]>) {}

  @Get('{:id}/events')
  async events(@Param(new ZodValidationPipe(idParam, () => ({ error: 'invalid_order_id' }))) { id }: z.output<typeof idParam>): Promise<OrderEventsResponse> {
    const events = await this.readEvents(id);
    if (events.length === 0) throw new ReplyError(404, { error: 'not_found', message: 'No such order' });
    return { orderId: id, events };
  }
}

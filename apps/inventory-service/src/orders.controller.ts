import { orderIdParamsSchema, type OrderIdParams, type ReservationResponse } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Param } from '@nestjs/common';
import { readReservation } from './reads';
import { POOL } from './tokens';

@Controller('orders')
export class OrdersController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get('{:id}/reservation')
  async reservation(@Param(new ZodValidationPipe(orderIdParamsSchema, () => ({ error: 'invalid_order_id' }))) { id }: OrderIdParams): Promise<ReservationResponse> {
    const reservation = await readReservation(this.pool, id);
    if (!reservation) throw new ReplyError(404, { error: 'not_found', message: 'No reservation recorded for this order' });
    return reservation;
  }
}

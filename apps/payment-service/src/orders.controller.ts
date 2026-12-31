import { orderIdParamsSchema, type OrderIdParams, type OrderPaymentsResponse } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Param } from '@nestjs/common';
import { readOrderPayments } from './reads';
import { POOL } from './tokens';

@Controller('orders')
export class OrdersController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get('{:id}/payments')
  async payments(@Param(new ZodValidationPipe(orderIdParamsSchema, () => ({ error: 'invalid_order_id' }))) { id }: OrderIdParams): Promise<OrderPaymentsResponse> {
    const payments = await readOrderPayments(this.pool, id);
    if (payments.length === 0) throw new ReplyError(404, { error: 'not_found', message: 'No payment recorded for this order' });
    return { orderId: id, payments };
  }
}

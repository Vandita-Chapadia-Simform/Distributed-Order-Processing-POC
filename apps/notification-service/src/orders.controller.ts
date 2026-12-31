import { orderIdParamsSchema, type OrderEmailsResponse, type OrderIdParams } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Param } from '@nestjs/common';
import { readOrderEmails } from './reads';
import { POOL } from './tokens';

@Controller('orders')
export class OrdersController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get('{:id}/emails')
  async emails(@Param(new ZodValidationPipe(orderIdParamsSchema, () => ({ error: 'invalid_order_id' }))) { id }: OrderIdParams): Promise<OrderEmailsResponse> {
    const emails = await readOrderEmails(this.pool, id);
    if (!emails) throw new ReplyError(404, { error: 'not_found', message: 'This order has not been seen' });
    return { orderId: id, emails };
  }
}

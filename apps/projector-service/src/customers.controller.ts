import type { CustomerStats } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Param } from '@nestjs/common';
import { z } from 'zod';
import { readCustomerStats } from './analytics';
import { POOL } from './tokens';

const customerParam = z.object({ id: z.string().trim().min(1) });

@Controller('customers')
export class CustomersController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get('{:id}/stats')
  async stats(@Param(new ZodValidationPipe(customerParam, () => ({ error: 'invalid_customer_id' }))) { id }: z.output<typeof customerParam>): Promise<CustomerStats> {
    const stats = await readCustomerStats(this.pool, id);
    if (!stats) throw new ReplyError(404, { error: 'not_found', message: 'No orders seen for this customer' });
    return stats;
  }
}

import { paymentsQuerySchema, type PaymentsQuery, type PaymentsResponse } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Query } from '@nestjs/common';
import { readPayments } from './reads';
import { POOL } from './tokens';

@Controller('payments')
export class PaymentsController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get()
  async list(@Query(new ZodValidationPipe(paymentsQuerySchema)) query: PaymentsQuery): Promise<PaymentsResponse> {
    return { payments: await readPayments(this.pool, query) };
  }
}

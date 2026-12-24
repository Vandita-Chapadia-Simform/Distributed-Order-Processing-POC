import type { OrderSummary, OrderTimeline } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { readTimeline, toSummary } from './projection';
import { POOL } from './tokens';

const idParam = z.object({ id: z.uuid() });
const orderId = new ZodValidationPipe(idParam, () => ({ error: 'invalid_order_id' }));

const notVisibleYet = { error: 'not_found', message: 'Order not visible yet, retry shortly' };

/** The command side answers before the projection catches up: a 404 for an order not projected yet asks the client to retry. */
@Controller('orders')
export class OrdersController {
  constructor(@Inject(POOL) private readonly pool: Pool) {}

  @Get('{:id}')
  async summary(@Param(orderId) { id }: z.output<typeof idParam>, @Res({ passthrough: true }) res: Response): Promise<OrderSummary> {
    const { rows } = await this.pool.query('SELECT * FROM order_summary WHERE order_id = $1', [id]);
    if (!rows[0]) {
      res.header('Retry-After', '1');
      throw new ReplyError(404, notVisibleYet);
    }
    return toSummary(rows[0]);
  }

  @Get('{:id}/timeline')
  async timeline(@Param(orderId) { id }: z.output<typeof idParam>, @Res({ passthrough: true }) res: Response): Promise<OrderTimeline> {
    const timeline = await readTimeline(this.pool, id);
    if (!timeline) {
      res.header('Retry-After', '1');
      throw new ReplyError(404, notVisibleYet);
    }
    return timeline;
  }
}

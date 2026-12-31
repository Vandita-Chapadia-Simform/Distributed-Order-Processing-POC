import { orderIdParamsSchema, type OrderIdParams, type OrderSummary, type OrderTimeline } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Controller, Get, Inject, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { readTimeline, summaryModel, toSummary, type RunningProjector } from './projection';
import { POOL, PROJECTORS } from './tokens';

const orderId = new ZodValidationPipe(orderIdParamsSchema, () => ({ error: 'invalid_order_id' }));

const notVisibleYet = { error: 'not_found', message: 'Order not visible yet, retry shortly' };

/** The command side answers before the projection catches up: a 404 for an order not projected yet asks the client to retry. */
@Controller('orders')
export class OrdersController {
  constructor(
    @Inject(POOL) private readonly pool: Pool,
    @Inject(PROJECTORS) private readonly projectors: RunningProjector[],
  ) {}

  /** `{ stale: true }` for an Order that waits behind a Dead letter in the read model served here, else nothing. */
  private staleness(orderId: string): { stale?: true } {
    return this.projectors.some((p) => p.name === summaryModel.name && p.isBlocked(orderId)) ? { stale: true } : {};
  }

  @Get('{:id}')
  async summary(@Param(orderId) { id }: OrderIdParams, @Res({ passthrough: true }) res: Response): Promise<OrderSummary> {
    const { rows } = await this.pool.query('SELECT * FROM order_summary WHERE order_id = $1', [id]);
    if (!rows[0]) {
      res.header('Retry-After', '1');
      throw new ReplyError(404, notVisibleYet);
    }
    return { ...toSummary(rows[0]), ...this.staleness(id) };
  }

  @Get('{:id}/timeline')
  async timeline(@Param(orderId) { id }: OrderIdParams, @Res({ passthrough: true }) res: Response): Promise<OrderTimeline> {
    const timeline = await readTimeline(this.pool, id);
    if (!timeline) {
      res.header('Retry-After', '1');
      throw new ReplyError(404, notVisibleYet);
    }
    return { ...timeline, ...this.staleness(id) };
  }
}

import { cancelOrderRequestSchema, type CancelOrderResponse } from '@dop/contracts';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Body, Controller, Headers, HttpCode, Inject, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import type { CancelOrderUseCase } from './cancel-order';
import { customerIdFrom } from './customer';
import { DomainError } from './domain/order';
import { ConcurrencyError } from './eventstore';
import { CANCEL_ORDER } from './tokens';

const orderId = new ZodValidationPipe(z.object({ id: z.uuid() }), () => ({ error: 'invalid_order_id' }));
const cancelBody = new ZodValidationPipe(cancelOrderRequestSchema);

/** What each domain refusal of a cancel answers. */
const statusOf = (err: DomainError) => (err.code === 'order_not_found' ? 404 : err.code === 'order_not_cancellable' ? 409 : 422);

/** Checks a request in the order the Fastify handler did: the order id, then the body, then the customer. */
@Controller('orders')
export class CancelOrderController {
  constructor(@Inject(CANCEL_ORDER) private readonly cancelOrder: CancelOrderUseCase) {}

  @Post('{:id}/cancel')
  @HttpCode(202)
  async cancel(
    @Param() rawParams: unknown,
    @Headers('x-customer-id') customer: unknown,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<CancelOrderResponse> {
    const { id } = orderId.transform(rawParams);
    // A cancel needs no body: none at all reads as an empty request.
    const { reason } = cancelBody.transform(body ?? {});
    const customerId = customerIdFrom(customer);
    try {
      return { orderId: (await this.cancelOrder({ orderId: id, reason, ...(customerId ? { customerId } : {}) })).orderId };
    } catch (err) {
      if (err instanceof DomainError) throw new ReplyError(statusOf(err), { error: err.code, message: err.message });
      // The order kept changing under every attempt: nothing was recorded, so the caller can simply try again.
      if (err instanceof ConcurrencyError) {
        res.header('Retry-After', '1');
        throw new ReplyError(503, { error: 'order_busy', message: 'The order changed while cancelling; try again' });
      }
      throw err;
    }
  }
}

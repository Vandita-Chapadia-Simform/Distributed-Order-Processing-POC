import { ANONYMOUS_CUSTOMER_ID, placeOrderRequestSchema, type PlaceOrderResponse } from '@dop/contracts';
import { ReplyError, ZodValidationPipe } from '@dop/http';
import { Body, Controller, Headers, HttpCode, Inject, Post } from '@nestjs/common';
import { customerIdFrom } from './customer';
import { DomainError } from './domain/order';
import { IdempotencyKeyReusedError, type PlaceOrderUseCase } from './place-order';
import { PLACE_ORDER } from './tokens';

const placeOrderBody = new ZodValidationPipe(placeOrderRequestSchema);

/** Checks a request in the order the Fastify handler did: the Idempotency-Key, then the body, then the customer. */
@Controller('orders')
export class PlaceOrderController {
  constructor(@Inject(PLACE_ORDER) private readonly placeOrder: PlaceOrderUseCase) {}

  @Post()
  @HttpCode(202)
  async place(@Headers('idempotency-key') key: unknown, @Headers('x-customer-id') customer: unknown, @Body() body: unknown): Promise<PlaceOrderResponse> {
    if (typeof key !== 'string' || key.trim() === '') {
      throw new ReplyError(400, { error: 'idempotency_key_required', message: 'Send an Idempotency-Key header' });
    }
    const request = placeOrderBody.transform(body);
    const customerId = customerIdFrom(customer) ?? ANONYMOUS_CUSTOMER_ID;
    try {
      const { orderId } = await this.placeOrder({ idempotencyKey: key.trim(), customerId, ...request });
      return { orderId };
    } catch (err) {
      if (err instanceof IdempotencyKeyReusedError) throw new ReplyError(422, { error: 'idempotency_key_reused', message: err.message });
      if (err instanceof DomainError) throw new ReplyError(422, { error: err.code, message: err.message });
      throw err;
    }
  }
}

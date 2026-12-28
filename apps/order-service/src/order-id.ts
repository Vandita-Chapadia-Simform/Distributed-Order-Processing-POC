import { orderIdParamsSchema } from '@dop/contracts';
import { ZodValidationPipe } from '@dop/http';

/** The order id in a route's path: a UUID, or 400 `invalid_order_id`. */
export const orderIdParam = new ZodValidationPipe(orderIdParamsSchema, () => ({ error: 'invalid_order_id' }));

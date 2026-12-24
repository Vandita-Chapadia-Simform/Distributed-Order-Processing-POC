import { ZodValidationPipe } from '@dop/http';
import { z } from 'zod';

const orderIdParams = z.object({ id: z.uuid() });
export type OrderIdParams = z.output<typeof orderIdParams>;

/** The order id in a route's path: a UUID, or 400 `invalid_order_id`. */
export const orderIdParam = new ZodValidationPipe(orderIdParams, () => ({ error: 'invalid_order_id' }));

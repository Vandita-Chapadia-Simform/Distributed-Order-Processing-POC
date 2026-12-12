import { z } from 'zod';
import { messageSchema } from './inventory';
import { simulationModeSchema } from './orders';

/** Routing keys of the payment Commands and Replies. */
export const paymentRoutingKeys = {
  chargePayment: 'payment.charge',
  paymentSucceeded: 'payment.succeeded',
  paymentDeclined: 'payment.declined',
} as const;

/** The mock provider is asked to behave as the Order requested. */
export const chargePaymentSchema = messageSchema(
  'ChargePayment',
  z.object({ amount: z.number().int().nonnegative(), simulate: simulationModeSchema }),
);
export type ChargePayment = z.infer<typeof chargePaymentSchema>;

export const paymentSucceededReplySchema = messageSchema(
  'PaymentSucceeded',
  z.object({ paymentId: z.uuid(), amount: z.number().int().nonnegative() }),
);
export type PaymentSucceededReply = z.infer<typeof paymentSucceededReplySchema>;

export const paymentDeclinedReplySchema = messageSchema('PaymentDeclined', z.object({ reason: z.string().min(1) }));
export type PaymentDeclinedReply = z.infer<typeof paymentDeclinedReplySchema>;

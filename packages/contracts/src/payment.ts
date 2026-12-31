import { z } from 'zod';
import { messageSchema } from './message';
import { simulationModeSchema } from './orders';

/** Routing keys of the payment Commands and Replies. */
export const paymentRoutingKeys = {
  chargePayment: 'payment.charge',
  paymentSucceeded: 'payment.succeeded',
  paymentDeclined: 'payment.declined',
  refundPayment: 'payment.refund',
  paymentRefunded: 'payment.refunded',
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

/** Give the money of a charge back: the Order was not waiting for it any more. */
export const refundPaymentSchema = messageSchema(
  'RefundPayment',
  z.object({ paymentId: z.uuid(), amount: z.number().int().nonnegative() }),
);
export type RefundPayment = z.infer<typeof refundPaymentSchema>;

export const paymentRefundedReplySchema = messageSchema('PaymentRefunded', z.object({ paymentId: z.uuid() }));
export type PaymentRefundedReply = z.infer<typeof paymentRefundedReplySchema>;

// ---- HTTP reads ----

/** `pending`: the provider has not answered the charge yet. */
export const paymentStatusSchema = z.enum(['succeeded', 'declined', 'pending']);
export type PaymentStatus = z.infer<typeof paymentStatusSchema>;

/** One money movement: the charge of an Order, or its Refund. */
export const paymentRecordSchema = z.object({
  paymentId: z.uuid(),
  orderId: z.uuid(),
  kind: z.enum(['charge', 'refund']),
  status: paymentStatusSchema,
  amountCents: z.number().int().nonnegative(),
  simulate: simulationModeSchema,
  /** Why a charge was declined. */
  reason: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type PaymentRecord = z.infer<typeof paymentRecordSchema>;

/** Query of `GET /payments`: optionally one status, and how many, 1 to 500, 100 by default. */
export const paymentsQuerySchema = z.object({ status: paymentStatusSchema.optional(), limit: z.coerce.number().int().min(1).max(500).default(100) });
export type PaymentsQuery = z.infer<typeof paymentsQuerySchema>;

export const paymentsResponseSchema = z.object({ payments: z.array(paymentRecordSchema) });
export type PaymentsResponse = z.infer<typeof paymentsResponseSchema>;

export const orderPaymentsResponseSchema = z.object({ orderId: z.uuid(), payments: z.array(paymentRecordSchema).min(1) });
export type OrderPaymentsResponse = z.infer<typeof orderPaymentsResponseSchema>;

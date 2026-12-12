import { z } from 'zod';
import { eventSchema } from './envelope';
import { missingLineSchema } from './inventory';

export const ORDER_EVENTS_STREAM = 'orders.events';

export const simulationModeSchema = z.enum(['success', 'decline', 'timeout', 'hang', 'flaky']);
export type SimulationMode = z.infer<typeof simulationModeSchema>;

// ---- command side: HTTP request and response ----

export const placeOrderRequestSchema = z.object({
  lines: z
    .array(z.object({ sku: z.string().min(1), qty: z.number().int().positive() }))
    .min(1),
  simulate: simulationModeSchema.default('success'),
});
export type PlaceOrderRequest = z.infer<typeof placeOrderRequestSchema>;

export const placeOrderResponseSchema = z.object({ orderId: z.uuid() });
export type PlaceOrderResponse = z.infer<typeof placeOrderResponseSchema>;

// ---- Domain events ----

export const orderLineSchema = z.object({
  sku: z.string().min(1),
  qty: z.number().int().positive(),
  unitPriceCents: z.number().int().nonnegative(),
});
export type OrderLine = z.infer<typeof orderLineSchema>;

export const orderPlacedPayloadSchema = z.object({
  customerId: z.string().min(1),
  lines: z.array(orderLineSchema).min(1),
  totalCents: z.number().int().nonnegative(),
  simulate: simulationModeSchema,
});
export type OrderPlacedPayload = z.infer<typeof orderPlacedPayloadSchema>;

export const orderPlacedEventSchema = eventSchema('OrderPlaced', orderPlacedPayloadSchema);
export type OrderPlacedEvent = z.infer<typeof orderPlacedEventSchema>;

export const stockReservedEventSchema = eventSchema('StockReserved', z.object({ reservationId: z.uuid() }));
export type StockReservedEvent = z.infer<typeof stockReservedEventSchema>;

export const orderRejectedPayloadSchema = z.object({
  reason: z.literal('out_of_stock'),
  missingLines: z.array(missingLineSchema).min(1),
});
export type OrderRejectedPayload = z.infer<typeof orderRejectedPayloadSchema>;
export const orderRejectedEventSchema = eventSchema('OrderRejected', orderRejectedPayloadSchema);
export type OrderRejectedEvent = z.infer<typeof orderRejectedEventSchema>;

// ---- query side: read model ----

export const orderStatusSchema = z.enum(['Placed', 'StockReserved', 'Rejected']);
export type OrderStatus = z.infer<typeof orderStatusSchema>;


export const orderSummarySchema = z.object({
  orderId: z.uuid(),
  status: orderStatusSchema,
  customerId: z.string(),
  totalCents: z.number().int().nonnegative(),
  lines: z.array(orderLineSchema),
  simulate: simulationModeSchema,
  placedAt: z.iso.datetime(),
  version: z.number().int().positive(),
});
export type OrderSummary = z.infer<typeof orderSummarySchema>;

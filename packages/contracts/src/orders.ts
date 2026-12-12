import { z } from 'zod';
import { eventSchema } from './envelope';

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

// ---- query side: read model ----

export const orderSummarySchema = z.object({
  orderId: z.uuid(),
  status: z.string(),
  customerId: z.string(),
  totalCents: z.number().int().nonnegative(),
  lines: z.array(orderLineSchema),
  simulate: simulationModeSchema,
  placedAt: z.iso.datetime(),
  version: z.number().int().positive(),
});
export type OrderSummary = z.infer<typeof orderSummarySchema>;

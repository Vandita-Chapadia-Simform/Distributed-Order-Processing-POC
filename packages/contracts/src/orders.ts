import { z } from 'zod';
import { actorSchema } from './actor';
import { eventEnvelopeSchema, eventSchema } from './envelope';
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

export const paymentSucceededEventSchema = eventSchema(
  'PaymentSucceeded',
  z.object({ paymentId: z.uuid(), amount: z.number().int().nonnegative() }),
);
export type PaymentSucceededEvent = z.infer<typeof paymentSucceededEventSchema>;

export const stockCommittedEventSchema = eventSchema('StockCommitted', z.object({ reservationId: z.uuid() }));
export type StockCommittedEvent = z.infer<typeof stockCommittedEventSchema>;

export const orderConfirmedEventSchema = eventSchema('OrderConfirmed', z.object({ total: z.number().int().nonnegative() }));
export type OrderConfirmedEvent = z.infer<typeof orderConfirmedEventSchema>;

export const paymentFailedEventSchema = eventSchema('PaymentFailed', z.object({ reason: z.string().min(1) }));
export type PaymentFailedEvent = z.infer<typeof paymentFailedEventSchema>;

export const stockReleasedEventSchema = eventSchema('StockReleased', z.object({ reservationId: z.uuid() }));
export type StockReleasedEvent = z.infer<typeof stockReleasedEventSchema>;

export const paymentTimedOutEventSchema = eventSchema('PaymentTimedOut', z.object({ deadlineAt: z.iso.datetime() }));
export type PaymentTimedOutEvent = z.infer<typeof paymentTimedOutEventSchema>;

export const orderExpiredEventSchema = eventSchema('OrderExpired', z.object({ reason: z.string().min(1) }));
export type OrderExpiredEvent = z.infer<typeof orderExpiredEventSchema>;

export const reservationTimedOutEventSchema = eventSchema('ReservationTimedOut', z.object({ deadlineAt: z.iso.datetime() }));
export type ReservationTimedOutEvent = z.infer<typeof reservationTimedOutEventSchema>;

/** Stock was reserved after the Order had ended: a Late reservation, to be released. */
export const lateReservationIgnoredEventSchema = eventSchema('LateReservationIgnored', z.object({ reservationId: z.uuid() }));
export type LateReservationIgnoredEvent = z.infer<typeof lateReservationIgnoredEventSchema>;

export const latePaymentIgnoredEventSchema = eventSchema('LatePaymentIgnored', z.object({ paymentId: z.uuid() }));
export type LatePaymentIgnoredEvent = z.infer<typeof latePaymentIgnoredEventSchema>;

export const paymentRefundedEventSchema = eventSchema('PaymentRefunded', z.object({ paymentId: z.uuid() }));
export type PaymentRefundedEvent = z.infer<typeof paymentRefundedEventSchema>;

/** The states an Order can be cancelled from. */
export const cancellableStatusSchema = z.enum(['Placed', 'StockReserved', 'Paid']);
export type CancellableStatus = z.infer<typeof cancellableStatusSchema>;

export const cancellationRequestedEventSchema = eventSchema(
  'CancellationRequested',
  z.object({ reason: z.string().min(1), fromState: cancellableStatusSchema }),
);
export type CancellationRequestedEvent = z.infer<typeof cancellationRequestedEventSchema>;

export const orderCancelledEventSchema = eventSchema('OrderCancelled', z.object({ reason: z.string().min(1) }));
export type OrderCancelledEvent = z.infer<typeof orderCancelledEventSchema>;

export const DEFAULT_CANCEL_REASON = 'customer_request';
export const cancelOrderRequestSchema = z.object({ reason: z.string().trim().min(1).max(200).default(DEFAULT_CANCEL_REASON) });
export type CancelOrderRequest = z.infer<typeof cancelOrderRequestSchema>;
export const cancelOrderResponseSchema = z.object({ orderId: z.uuid() });
export type CancelOrderResponse = z.infer<typeof cancelOrderResponseSchema>;

// ---- background jobs ----

/** The BullMQ queue of Payment deadline jobs, and the job each Order gets once its charge is sent. */
export const PAYMENT_DEADLINE_QUEUE = 'payment-deadline';
export const paymentDeadlineJobId = (orderId: string) => `deadline-${orderId}`;

/** The BullMQ queue of Reservation deadline jobs, and the job each Order gets when it is placed. */
export const RESERVATION_DEADLINE_QUEUE = 'reservation-deadline';
export const reservationDeadlineJobId = (orderId: string) => `reservation-deadline-${orderId}`;

/** The job of either deadline. */
export const deadlineJobSchema = z.object({ orderId: z.uuid() });
export type DeadlineJob = z.infer<typeof deadlineJobSchema>;

// ---- query side: read model ----

export const orderStatusSchema = z.enum(['Placed', 'StockReserved', 'Paid', 'Confirmed', 'ReleasingStock', 'PaymentFailed', 'Expiring', 'Expired', 'Cancelling', 'Cancelled', 'Rejected']);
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
  /** Only on an Order this read model has stopped advancing, blocked or discarded: this is its last good state. */
  stale: z.literal(true).optional(),
});
export type OrderSummary = z.infer<typeof orderSummarySchema>;

/** One step in an Order's history: what happened, who did it and when. */
export const timelineEntrySchema = z.object({
  version: z.number().int().positive(),
  type: z.string().min(1),
  actor: actorSchema,
  occurredAt: z.iso.datetime(),
  payload: z.unknown(),
});
export type TimelineEntry = z.infer<typeof timelineEntrySchema>;

export const orderTimelineSchema = z.object({ orderId: z.uuid(), entries: z.array(timelineEntrySchema), stale: z.literal(true).optional() });
export type OrderTimeline = z.infer<typeof orderTimelineSchema>;

/** The raw event stream of one Order, as stored (admin audit view). */
export const orderEventsResponseSchema = z.object({ orderId: z.uuid(), events: z.array(eventEnvelopeSchema).min(1) });
export type OrderEventsResponse = z.infer<typeof orderEventsResponseSchema>;

/** A second read model, built from the same Stream by its own consumer group: what one customer has ordered. */
export const customerStatsSchema = z.object({
  customerId: z.string().min(1),
  ordersPlaced: z.number().int().nonnegative(),
  totalPlacedCents: z.number().int().nonnegative(),
});
export type CustomerStats = z.infer<typeof customerStatsSchema>;

/** One read model and its consumer group: where it is, and whether it stopped. */
export const readModelStatusSchema = z.object({
  name: z.string().min(1),
  group: z.string().min(1),
  /** `halted`: it found a gap in a stream and stopped; a rebuild replays it from the start. */
  state: z.enum(['running', 'halted']),
  reason: z.string().nullable(),
  /** Stream entries not given to the group yet. */
  lag: z.number().int().nonnegative(),
  /** Entries given and not acknowledged yet. */
  pending: z.number().int().nonnegative(),
  caughtUp: z.boolean(),
  /** Orders that wait behind a Dead letter in this group. They do not count as lag. */
  blockedOrders: z.number().int().nonnegative().optional(),
  /** Orders frozen because an Operator discarded one of their events here; a rebuild starts them over. */
  discardedOrders: z.number().int().nonnegative().optional(),
});
export type ReadModelStatus = z.infer<typeof readModelStatusSchema>;

export const readModelsResponseSchema = z.object({ readModels: z.array(readModelStatusSchema) });
export type ReadModelsResponse = z.infer<typeof readModelsResponseSchema>;

/** A rebuild has emptied the read model and rewound its group; it is replaying the Stream from the start. */
export const rebuildResponseSchema = z.object({ name: z.string().min(1), group: z.string().min(1), status: z.literal('rebuilding') });
export type RebuildResponse = z.infer<typeof rebuildResponseSchema>;

/** Path parameters of a route about one order (`/orders/:id/...`): the order id, a UUID. */
export const orderIdParamsSchema = z.object({ id: z.uuid() });
export type OrderIdParams = z.infer<typeof orderIdParamsSchema>;

/** Path parameters of `/customers/:id/stats`: the customer id, trimmed and not empty. */
export const customerIdParamsSchema = z.object({ id: z.string().trim().min(1) });
export type CustomerIdParams = z.infer<typeof customerIdParamsSchema>;

/** Path parameters of `/admin/read-models/:name/rebuild`: the read model's name. */
export const readModelParamsSchema = z.object({ name: z.string().min(1) });
export type ReadModelParams = z.infer<typeof readModelParamsSchema>;

import { z } from 'zod';
import { messageSchema } from './message';

/** Routing keys of the Commands and Replies exchanges. */
export const routingKeys = {
  reserveStock: 'inventory.reserve',
  stockReserved: 'inventory.reserved',
  outOfStock: 'inventory.out-of-stock',
  commitStock: 'inventory.commit',
  stockCommitted: 'inventory.committed',
  releaseStock: 'inventory.release',
  stockReleased: 'inventory.released',
} as const;

const stockLineSchema = z.object({ sku: z.string().min(1), qty: z.number().int().positive() });

export const reserveStockSchema = messageSchema('ReserveStock', z.object({ lines: z.array(stockLineSchema).min(1) }));
export type ReserveStock = z.infer<typeof reserveStockSchema>;

export const stockReservedReplySchema = messageSchema('StockReserved', z.object({ reservationId: z.uuid() }));
export type StockReservedReply = z.infer<typeof stockReservedReplySchema>;

export const missingLineSchema = z.object({
  sku: z.string().min(1),
  requested: z.number().int().positive(),
  available: z.number().int().nonnegative(),
});
export type MissingLine = z.infer<typeof missingLineSchema>;

export const outOfStockReplySchema = messageSchema('OutOfStock', z.object({ missingLines: z.array(missingLineSchema).min(1) }));
export type OutOfStockReply = z.infer<typeof outOfStockReplySchema>;

export const commitStockSchema = messageSchema('CommitStock', z.object({ reservationId: z.uuid() }));
export type CommitStock = z.infer<typeof commitStockSchema>;

export const stockCommittedReplySchema = messageSchema('StockCommitted', z.object({ reservationId: z.uuid() }));
export type StockCommittedReply = z.infer<typeof stockCommittedReplySchema>;

export const releaseStockSchema = messageSchema('ReleaseStock', z.object({ reservationId: z.uuid() }));
export type ReleaseStock = z.infer<typeof releaseStockSchema>;

export const stockReleasedReplySchema = messageSchema('StockReleased', z.object({ reservationId: z.uuid() }));
export type StockReleasedReply = z.infer<typeof stockReleasedReplySchema>;

// ---- HTTP reads ----

/** Path parameter of `GET /stock/:sku`. */
export const skuParamsSchema = z.object({ sku: z.string().trim().min(1) });
export type SkuParams = z.infer<typeof skuParamsSchema>;

/** The stock of one SKU. `available` is what a new Order can still reserve: on hand less reserved. */
export const stockLevelSchema = z.object({
  sku: z.string().min(1),
  onHand: z.number().int().nonnegative(),
  reserved: z.number().int().nonnegative(),
  available: z.number().int().nonnegative(),
});
export type StockLevel = z.infer<typeof stockLevelSchema>;

export const stockResponseSchema = z.object({ stock: z.array(stockLevelSchema) });
export type StockResponse = z.infer<typeof stockResponseSchema>;

export const reservationStatusSchema = z.enum(['reserved', 'committed', 'released']);
export type ReservationStatus = z.infer<typeof reservationStatusSchema>;

/** The Reservation of one Order, with one line per SKU. */
export const reservationResponseSchema = z.object({
  orderId: z.uuid(),
  reservationId: z.uuid(),
  status: reservationStatusSchema,
  lines: z.array(stockLineSchema),
  createdAt: z.iso.datetime(),
});
export type ReservationResponse = z.infer<typeof reservationResponseSchema>;

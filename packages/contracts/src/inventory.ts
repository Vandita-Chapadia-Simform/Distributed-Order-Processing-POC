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

import { z } from 'zod';
import { actorSchema } from './actor';

/** Routing keys of the Commands and Replies exchanges. */
export const routingKeys = {
  reserveStock: 'inventory.reserve',
  stockReserved: 'inventory.reserved',
  outOfStock: 'inventory.out-of-stock',
  commitStock: 'inventory.commit',
  stockCommitted: 'inventory.committed',
} as const;

/** The envelope Commands and Replies carry over RabbitMQ. */
export const messageEnvelopeSchema = z.object({
  messageId: z.uuid(),
  schemaVersion: z.number().int().positive(),
  type: z.string().min(1),
  orderId: z.string().min(1),
  correlationId: z.string().min(1),
  causationId: z.string().min(1).nullable(),
  occurredAt: z.iso.datetime(),
  actor: actorSchema,
  payload: z.unknown(),
});
export type MessageEnvelope = z.infer<typeof messageEnvelopeSchema>;

export function messageSchema<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return messageEnvelopeSchema.extend({ type: z.literal(type), payload });
}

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

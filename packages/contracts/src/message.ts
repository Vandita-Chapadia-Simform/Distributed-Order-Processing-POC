import { z } from 'zod';
import { actorSchema } from './actor';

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

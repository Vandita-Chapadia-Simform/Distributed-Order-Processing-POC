import { z } from 'zod';
import { actorSchema } from './actor';

export const EVENT_SCHEMA_VERSION = 1;

/** The standard envelope every Domain event carries. */
export const eventEnvelopeSchema = z.object({
  eventId: z.uuid(),
  schemaVersion: z.number().int().positive(),
  type: z.string().min(1),
  streamId: z.string().min(1),
  version: z.number().int().positive(),
  occurredAt: z.iso.datetime(),
  correlationId: z.string().min(1),
  causationId: z.string().min(1).nullable(),
  actor: actorSchema,
  payload: z.unknown(),
});
export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;

/** Envelope with a typed payload for one event type. */
export function eventSchema<T extends string, P extends z.ZodType>(type: T, payload: P) {
  return eventEnvelopeSchema.extend({ type: z.literal(type), payload });
}

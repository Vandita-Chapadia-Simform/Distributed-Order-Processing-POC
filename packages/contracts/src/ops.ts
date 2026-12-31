import { z } from 'zod';
import { actorSchema } from './actor';

/** The header that names the operator; every change an operator makes is recorded against it. */
export const OPERATOR_HEADER = 'x-operator-id';

/** A Dead letter is replayed at most this many times; after that an operator must discard it or fix it by hand. */
export const MAX_REPLAYS = 5;

export const deadLetterSourceSchema = z.enum(['rabbitmq', 'bullmq', 'stream']);
export type DeadLetterSource = z.infer<typeof deadLetterSourceSchema>;

/** One Dead letter: a RabbitMQ message in a DLQ, a BullMQ job in a failed set, or a Stream entry one consumer group cannot read. */
export const deadLetterSchema = z.object({
  source: deadLetterSourceSchema,
  /** The DLQ (RabbitMQ), the job queue (BullMQ) or `<stream>.<group>.dlq` (Stream) it sits in. */
  queue: z.string().min(1),
  /** Unique within its queue; use it with the queue to replay or discard. */
  id: z.string().min(1),
  /** The routing key it was published with (RabbitMQ) the job name (BullMQ) or the event type (Stream). */
  routingKey: z.string().nullable(),
  /** Failures so far. */
  attempts: z.number().int().nonnegative(),
  failureReason: z.string().nullable(),
  failedAt: z.iso.datetime().nullable(),
  failedService: z.string().nullable(),
  /** How many times an operator has replayed it already. */
  replayCount: z.number().int().nonnegative(),
  payload: z.unknown(),
});
export type DeadLetter = z.infer<typeof deadLetterSchema>;

export const deadLettersResponseSchema = z.object({ deadLetters: z.array(deadLetterSchema) });
export type DeadLettersResponse = z.infer<typeof deadLettersResponseSchema>;

export const replayOutcomeSchema = z.object({
  queue: z.string().min(1),
  id: z.string().min(1),
  outcome: z.enum(['replayed', 'refused']),
  /** Why it was refused. */
  reason: z.string().optional(),
  replayCount: z.number().int().nonnegative(),
});
export type ReplayOutcome = z.infer<typeof replayOutcomeSchema>;

export const replayResponseSchema = z.object({
  replayed: z.number().int().nonnegative(),
  refused: z.number().int().nonnegative(),
  results: z.array(replayOutcomeSchema),
});
export type ReplayResponse = z.infer<typeof replayResponseSchema>;

export const auditActionSchema = z.enum(['replay', 'discard']);

/** What an operator did, to whom, and when. */
export const auditEntrySchema = z.object({
  at: z.iso.datetime(),
  operator: actorSchema,
  action: auditActionSchema,
  source: deadLetterSourceSchema,
  queue: z.string().min(1),
  id: z.string().min(1),
  /** The failure it carried when the operator acted on it. */
  failureReason: z.string().nullable(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;

export const auditResponseSchema = z.object({ entries: z.array(auditEntrySchema) });
export type AuditResponse = z.infer<typeof auditResponseSchema>;

export const rabbitQueueStatSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(['work', 'retry', 'dlq']),
  depth: z.number().int().nonnegative(),
  consumers: z.number().int().nonnegative(),
});

export const jobQueueStatSchema = z.object({
  name: z.string().min(1),
  waiting: z.number().int().nonnegative(),
  active: z.number().int().nonnegative(),
  delayed: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

/** One consumer group of a Stream. */
export const streamGroupStatSchema = z.object({
  name: z.string().min(1),
  group: z.string().min(1),
  lag: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  deadLetters: z.number().int().nonnegative(),
});

/** Queue depths and failure counts. */
export const statsResponseSchema = z.object({
  rabbitmq: z.array(rabbitQueueStatSchema),
  bullmq: z.array(jobQueueStatSchema),
  streams: z.array(streamGroupStatSchema).optional(),
  /** Messages in DLQs, jobs in failed sets and Stream Dead letters: what an operator has to look at. */
  deadLetters: z.number().int().nonnegative(),
});
export type StatsResponse = z.infer<typeof statsResponseSchema>;

/** Query of `GET /dead-letters` and `POST /dead-letters/replay`: optionally one queue. */
export const deadLettersQuerySchema = z.object({ queue: z.string().min(1).optional() });
export type DeadLettersQuery = z.infer<typeof deadLettersQuerySchema>;

/** Path parameters of a route about one Dead letter (`/dead-letters/:queue/:id/...`). */
export const deadLetterParamsSchema = z.object({ queue: z.string().min(1), id: z.string().min(1) });
export type DeadLetterParams = z.infer<typeof deadLetterParamsSchema>;

/** Query of `GET /audit`: how many entries, 1 to 500, 100 by default. */
export const auditQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });
export type AuditQuery = z.infer<typeof auditQuerySchema>;

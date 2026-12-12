import {
  PAYMENT_DEADLINE_QUEUE,
  paymentDeadlineJobId,
  paymentDeadlineJobSchema,
  type PaymentDeadlineJob,
} from '@dop/contracts';
import { withTransaction, type Pool } from '@dop/db';
import type { Publisher } from '@dop/outbox';
import { Queue, UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import { enqueueSagaCommands } from './commands';
import type { Catalogue } from './domain/catalogue';
import { decide, fold, type OrderEvent } from './domain/order';
import { nextCommands } from './domain/saga';
import { appendEvents, readStream } from './eventstore';

/** A deadline job is tried this many times in all, with exponential backoff from `backoffMs`. */
export const DEADLINE_ATTEMPTS = 3;

export interface DeadlineQueueOptions {
  connection: ConnectionOptions;
  /** Redis key prefix, to keep a test's jobs apart from everyone else's. */
  prefix?: string;
}

export function createDeadlineQueue({ connection, prefix }: DeadlineQueueOptions): Queue<PaymentDeadlineJob> {
  return new Queue<PaymentDeadlineJob>(PAYMENT_DEADLINE_QUEUE, { connection, ...(prefix ? { prefix } : {}) });
}

export interface DeadlineScheduleOptions {
  /** How long a payment may take to answer. */
  delayMs: number;
  backoffMs?: number;
}

/**
 * Publishes `schedule` outbox rows: one delayed job per order, under a job id derived from the order.
 * The relay is at-least-once, and BullMQ ignores an add under an id it already holds, so a repeated
 * row never starts a second deadline.
 */
export function schedulePublisher(queue: Queue<PaymentDeadlineJob>, { delayMs, backoffMs = 1000 }: DeadlineScheduleOptions): Publisher {
  return async (row) => {
    if (row.routingKey !== PAYMENT_DEADLINE_QUEUE) throw new Error(`No job queue "${row.routingKey}" to schedule on`);
    const job = paymentDeadlineJobSchema.parse(row.message);
    await queue.add(PAYMENT_DEADLINE_QUEUE, job, {
      jobId: paymentDeadlineJobId(job.orderId),
      delay: delayMs,
      attempts: DEADLINE_ATTEMPTS,
      backoff: { type: 'exponential', delay: backoffMs },
    });
  };
}

export interface DeadlineHandlerDeps {
  pool: Pool;
  catalogue: Catalogue;
}

/**
 * The Payment deadline fired for an order. If the order is still waiting for its payment it starts
 * expiring and its stock is released; otherwise nothing is recorded. The new events and the release
 * command commit in one transaction, so a failed attempt leaves nothing behind for the retry.
 */
export function createDeadlineHandler({ pool, catalogue }: DeadlineHandlerDeps) {
  return async (job: PaymentDeadlineJob, { deadlineAt, jobId }: { deadlineAt: string; jobId: string }): Promise<void> => {
    await withTransaction(pool, async (client) => {
      const history = await readStream(client, job.orderId);
      const state = fold(job.orderId, history.map((e) => ({ type: e.type, payload: e.payload }) as OrderEvent));
      if (!state) return; // an order this service never recorded: nothing to expire

      const events = decide(state, { type: 'RecordPaymentTimedOut', deadlineAt }, catalogue);
      if (events.length === 0) return; // the order moved on before the deadline

      await appendEvents(client, {
        streamId: job.orderId,
        expectedVersion: state.version,
        events,
        actor: { kind: 'system', id: 'payment-deadline' },
        correlationId: job.orderId,
        causationId: jobId,
      });
      await enqueueSagaCommands(client, nextCommands(state, events), { orderId: job.orderId, causationId: jobId });
    });
  };
}

export interface DeadlineWorkerOptions extends DeadlineQueueOptions {
  handler: ReturnType<typeof createDeadlineHandler>;
}

/** The worker that fires deadline jobs. A failed attempt is retried by BullMQ, then stays in its failed set. */
export function startDeadlineWorker({ connection, prefix, handler }: DeadlineWorkerOptions): Worker<PaymentDeadlineJob> {
  return new Worker<PaymentDeadlineJob>(
    PAYMENT_DEADLINE_QUEUE,
    async (job) => {
      const parsed = paymentDeadlineJobSchema.safeParse(job.data);
      // A job nobody can read is not retried: waiting will not mend it, so it goes straight to the failed set.
      if (!parsed.success) throw new UnrecoverableError(`invalid payment-deadline job: ${parsed.error.message}`);
      const data = parsed.data;
      const deadlineAt = new Date(job.timestamp + (job.opts.delay ?? 0)).toISOString();
      await handler(data, { deadlineAt, jobId: job.id ?? paymentDeadlineJobId(data.orderId) });
    },
    { connection, ...(prefix ? { prefix } : {}) },
  );
}

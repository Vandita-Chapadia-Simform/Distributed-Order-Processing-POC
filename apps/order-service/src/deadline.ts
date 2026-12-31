import {
  PAYMENT_DEADLINE_QUEUE,
  paymentDeadlineJobId,
  RESERVATION_DEADLINE_QUEUE,
  reservationDeadlineJobId,
  deadlineJobSchema,
  type DeadlineJob,
} from '@dop/contracts';
import { withTransaction, type Pool } from '@dop/db';
import type { Publisher } from '@dop/outbox';
import { Queue, UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import { enqueueSagaCommands } from './commands';
import type { Catalogue } from './domain/catalogue';
import { decide, fold, type OrderCommand, type OrderEvent } from './domain/order';
import { nextCommands } from './domain/saga';
import { appendEvents, readStream } from './eventstore';

/** A deadline job is tried this many times in all, with exponential backoff from `backoffMs`. */
export const DEADLINE_ATTEMPTS = 3;

/** A saga step that must be answered in time: its queue, its job per order, and what the order is told when time is up. */
export interface StepDeadline {
  /** The BullMQ queue, the routing key of its `schedule` outbox rows, and the Actor of the events it causes. */
  queue: string;
  jobId: (orderId: string) => string;
  timedOut: (deadlineAt: string) => OrderCommand;
}

export const paymentDeadline: StepDeadline = {
  queue: PAYMENT_DEADLINE_QUEUE,
  jobId: paymentDeadlineJobId,
  timedOut: (deadlineAt) => ({ type: 'RecordPaymentTimedOut', deadlineAt }),
};

export const reservationDeadline: StepDeadline = {
  queue: RESERVATION_DEADLINE_QUEUE,
  jobId: reservationDeadlineJobId,
  timedOut: (deadlineAt) => ({ type: 'RecordReservationTimedOut', deadlineAt }),
};

export interface DeadlineQueueOptions {
  /** Which deadline; the Payment deadline unless given. */
  step?: StepDeadline;
  connection: ConnectionOptions;
  /** Redis key prefix, to keep a test's jobs apart from everyone else's. */
  prefix?: string;
}

export function createDeadlineQueue({ step = paymentDeadline, connection, prefix }: DeadlineQueueOptions): Queue<DeadlineJob> {
  return new Queue<DeadlineJob>(step.queue, { connection, ...(prefix ? { prefix } : {}) });
}

export interface DeadlineScheduleOptions {
  step?: StepDeadline;
  /** How long the step may take to answer. */
  delayMs: number;
  backoffMs?: number;
}

/**
 * Publishes `schedule` outbox rows: one delayed job per order, under a job id derived from the order.
 * The relay is at-least-once, and BullMQ ignores an add under an id it already holds, so a repeated
 * row never starts a second deadline.
 */
export function schedulePublisher(queue: Queue<DeadlineJob>, { step = paymentDeadline, delayMs, backoffMs = 1000 }: DeadlineScheduleOptions): Publisher {
  return async (row) => {
    if (row.routingKey !== step.queue) throw new Error(`No job queue "${row.routingKey}" to schedule on`);
    const job = deadlineJobSchema.parse(row.message);
    await queue.add(step.queue, job, {
      jobId: step.jobId(job.orderId),
      delay: delayMs,
      attempts: DEADLINE_ATTEMPTS,
      backoff: { type: 'exponential', delay: backoffMs },
    });
  };
}

export interface DeadlineHandlerDeps {
  step?: StepDeadline;
  pool: Pool;
  catalogue: Catalogue;
}

/**
 * The deadline of a step fired for an order. If the order still waits for that step it records the timeout and
 * what follows from it; otherwise nothing is recorded. The new events and any command commit in one
 * transaction, so a failed attempt leaves nothing behind for the retry.
 */
export function createDeadlineHandler({ step = paymentDeadline, pool, catalogue }: DeadlineHandlerDeps) {
  return async (job: DeadlineJob, { deadlineAt, jobId }: { deadlineAt: string; jobId: string }): Promise<void> => {
    await withTransaction(pool, async (client) => {
      const history = await readStream(client, job.orderId);
      const state = fold(job.orderId, history.map((e) => ({ type: e.type, payload: e.payload }) as OrderEvent));
      if (!state) return; // an order this service never recorded: nothing to expire

      const events = decide(state, step.timedOut(deadlineAt), catalogue);
      if (events.length === 0) return; // the order moved on before the deadline

      await appendEvents(client, {
        streamId: job.orderId,
        expectedVersion: state.version,
        events,
        actor: { kind: 'system', id: step.queue },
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
export function startDeadlineWorker({ step = paymentDeadline, connection, prefix, handler }: DeadlineWorkerOptions): Worker<DeadlineJob> {
  return new Worker<DeadlineJob>(
    step.queue,
    async (job) => {
      const parsed = deadlineJobSchema.safeParse(job.data);
      // A job nobody can read is not retried: waiting will not mend it, so it goes straight to the failed set.
      if (!parsed.success) throw new UnrecoverableError(`invalid ${step.queue} job: ${parsed.error.message}`);
      const data = parsed.data;
      const deadlineAt = new Date(job.timestamp + (job.opts.delay ?? 0)).toISOString();
      await handler(data, { deadlineAt, jobId: job.id ?? step.jobId(data.orderId) });
    },
    { connection, ...(prefix ? { prefix } : {}) },
  );
}

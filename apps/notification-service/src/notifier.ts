import {
  SEND_EMAIL_QUEUE,
  orderCancelledEventSchema,
  orderConfirmedEventSchema,
  orderExpiredEventSchema,
  orderPlacedEventSchema,
  orderRejectedEventSchema,
  paymentFailedEventSchema,
  type EmailParams,
  type EmailTemplate,
  type EventEnvelope,
  type SendEmailJob,
} from '@dop/contracts';
import type { Pool, PoolClient } from '@dop/db';
import { processOnce } from '@dop/messaging';
import { consume, ensureGroup, openDeadLetters, readEvent, readTyped, watchProgress } from '@dop/streams';
import type { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { recipientFor } from './templates';

/** The inbox consumer name; the Stream group is named separately by the caller. */
export const CONSUMER = 'notifications';

/** What an event that deserves an email is mailed with: its template and the facts the template needs. */
function emailFor(event: EventEnvelope): { template: EmailTemplate; params: EmailParams } | null {
  switch (event.type) {
    case 'OrderConfirmed':
      return { template: 'order-confirmed', params: { totalCents: readTyped(orderConfirmedEventSchema, event).payload.total } };
    case 'OrderRejected': {
      const { missingLines, reason } = readTyped(orderRejectedEventSchema, event).payload;
      return { template: 'order-rejected', params: { reason, missingLines } };
    }
    case 'PaymentFailed':
      return { template: 'payment-failed', params: { reason: readTyped(paymentFailedEventSchema, event).payload.reason } };
    case 'OrderExpired':
      return { template: 'order-expired', params: { reason: readTyped(orderExpiredEventSchema, event).payload.reason } };
    case 'OrderCancelled':
      return { template: 'order-cancelled', params: { reason: readTyped(orderCancelledEventSchema, event).payload.reason } };
    default:
      return null;
  }
}

async function logEmail(client: PoolClient, event: EventEnvelope, template: EmailTemplate, recipient: string | null, status: 'queued' | 'skipped') {
  // DO NOTHING: the worker may already have logged the send, and a log row must never fail the handler.
  await client.query('INSERT INTO email_log (event_id, order_id, template, recipient, status) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING', [
    event.eventId,
    event.streamId,
    template,
    recipient,
    status,
  ]);
}

/**
 * React to one Domain event from the Stream. OrderPlaced is remembered, because it is the only event that
 * says whose order it is. An event that ends an order in an email becomes one send-email job, under the
 * event id as job id. The inbox row, the log row and the job commit together: if the job cannot be added
 * the transaction rolls back and the retry starts over; if the commit is lost after the job was added, the
 * retry adds the same job id again, which BullMQ ignores. Nothing else the order does waits on this.
 */
export async function handleEvent(pool: Pool, queue: Queue<SendEmailJob>, event: EventEnvelope): Promise<void> {
  if (event.type === 'OrderPlaced') {
    const { customerId } = readTyped(orderPlacedEventSchema, event).payload;
    await pool.query('INSERT INTO order_contacts (order_id, customer_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [event.streamId, customerId]);
    return;
  }

  const email = emailFor(event);
  if (!email) return;

  await processOnce(pool, CONSUMER, event.eventId, async (client) => {
    const { rows } = await client.query<{ customer_id: string }>('SELECT customer_id FROM order_contacts WHERE order_id = $1', [event.streamId]);
    if (!rows[0]) {
      // Not seen: the order was placed before this service existed. Waiting would block every mail behind it.
      await logEmail(client, event, email.template, null, 'skipped');
      return;
    }
    const to = recipientFor(rows[0].customer_id);
    await logEmail(client, event, email.template, to, 'queued');
    await queue.add(SEND_EMAIL_QUEUE, { to, template: email.template, orderId: event.streamId, params: email.params }, { jobId: event.eventId });
  });
}

export interface NotifierOptions {
  pool: Pool;
  queue: Queue<SendEmailJob>;
  /** Dedicated connection: the consumer's blocking reads hold it. */
  redis: Redis;
  stream: string;
  group: string;
  consumer: string;
  blockMs?: number;
  retryDelayMs?: number;
  /** How long one entry may take before `stuck()` reports it. */
  stuckAfterMs?: number;
  /** What to do with each event; `handleEvent` unless given. */
  handle?: typeof handleEvent;
  onError?: (err: unknown) => void;
}

export interface RunningNotifier {
  stop(): Promise<void>;
  /** Settles if the consumer halts. */
  done: Promise<void>;
  /** Which entry it is stuck on, and why, if one has been failing for too long. It is still retrying. */
  stuck(): string | undefined;
}

/**
 * Join the consumer group at the start of the stream and queue mail for every event that needs it. An event it cannot
 * read is a Dead letter and blocks its Order here: carrying on past an unreadable OrderPlaced would lose the final email.
 */
export async function startNotifier(opts: NotifierOptions): Promise<RunningNotifier> {
  const { pool, queue, redis, stream, group, consumer, blockMs, retryDelayMs, stuckAfterMs, handle = handleEvent, onError } = opts;
  await ensureGroup(redis, stream, group, '0');
  // Each email stands alone, so after a Discard the Order's later events are still handled.
  const deadLetters = await openDeadLetters({ redis, stream, group, service: 'notification-service', afterDiscard: 'skip' });
  const abort = new AbortController();
  const progress = watchProgress(stuckAfterMs);
  const done = consume<unknown>({
    redis,
    stream,
    group,
    consumer,
    signal: abort.signal,
    blockMs,
    retryDelayMs,
    onError,
    progress,
    deadLetters,
    handler: (raw) => handle(pool, queue, readEvent(raw)),
  });
  done.catch((err) => onError?.(err));
  return {
    done,
    stuck: () => progress.stuck(),
    async stop() {
      abort.abort();
      await done.catch(() => undefined);
    },
  };
}

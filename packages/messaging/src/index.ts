import { randomUUID } from 'node:crypto';
import { EVENT_SCHEMA_VERSION, type MessageEnvelope } from '@dop/contracts';
import type { Migration, Pool, PoolClient } from '@dop/db';
import { withTransaction } from '@dop/db';
import type { OutboxRecord, Publisher } from '@dop/outbox';
import amqp, { type Channel, type ConfirmChannel, type ConsumeMessage } from 'amqplib';

export type { ConfirmChannel, GetMessage } from 'amqplib';

// ---------------------------------------------------------------- topology

export interface QueueSpec {
  name: string;
  exchange: string;
  /** Topic patterns binding the queue to its exchange. */
  bindings: string[];
}

export interface TopologySpec {
  exchanges: string[];
  queues: QueueSpec[];
  /** One delay per retry tier; a message gets this many retries before the DLQ. */
  retryDelaysMs: number[];
}

export const DEFAULT_RETRY_DELAYS_MS = [2000, 10_000, 30_000];

/** Parse "2000,10000,30000"; a missing value yields the default. */
export function parseRetryDelays(value?: string): number[] {
  if (value === undefined || value.trim() === '') return DEFAULT_RETRY_DELAYS_MS;
  const delays = value.split(',').map((v) => Number(v.trim()));
  if (delays.length === 0 || delays.some((d) => !Number.isInteger(d) || d <= 0)) {
    throw new Error(`Invalid retry delays "${value}": expected comma-separated positive integers (ms)`);
  }
  return delays;
}

export const retryQueueName = (queue: string, tier: number) => `${queue}.retry.${tier}`;
export const deadLetterQueueName = (queue: string) => `${queue}.dlq`;

export interface SystemTopology {
  exchanges: { commands: string; replies: string };
  queues: { inventoryCommands: string; paymentCommands: string; orderReplies: string };
  spec: TopologySpec;
}

/** The system's exchanges and work queues, in one place. A prefix isolates tests. */
export function systemTopology({
  prefix = '',
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
}: { prefix?: string; retryDelaysMs?: number[] } = {}): SystemTopology {
  const exchanges = { commands: `${prefix}commands`, replies: `${prefix}replies` };
  const queues = {
    inventoryCommands: `${prefix}inventory.commands`,
    paymentCommands: `${prefix}payment.commands`,
    orderReplies: `${prefix}order.replies`,
  };
  return {
    exchanges,
    queues,
    spec: {
      exchanges: [exchanges.commands, exchanges.replies],
      queues: [
        { name: queues.inventoryCommands, exchange: exchanges.commands, bindings: ['inventory.*'] },
        { name: queues.paymentCommands, exchange: exchanges.commands, bindings: ['payment.*'] },
        { name: queues.orderReplies, exchange: exchanges.replies, bindings: ['inventory.*', 'payment.*'] },
      ],
      retryDelaysMs,
    },
  };
}

/**
 * Declare exchanges, work queues, TTL retry queues and DLQs. Idempotent, and the single
 * place that knows the shape: every service calls it at startup.
 * A retry queue holds a message for its delay, then dead-letters it back to the work queue.
 */
export async function declareTopology(ch: Channel, spec: TopologySpec): Promise<void> {
  for (const exchange of spec.exchanges) await ch.assertExchange(exchange, 'topic', { durable: true });
  for (const q of spec.queues) {
    await ch.assertQueue(q.name, { durable: true });
    for (const pattern of q.bindings) await ch.bindQueue(q.name, q.exchange, pattern);
    for (const [i, delay] of spec.retryDelaysMs.entries()) {
      await ch.assertQueue(retryQueueName(q.name, i + 1), {
        durable: true,
        arguments: { 'x-message-ttl': delay, 'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': q.name },
      });
    }
    await ch.assertQueue(deadLetterQueueName(q.name), { durable: true });
  }
}

export async function deleteTopology(ch: Channel, spec: TopologySpec): Promise<void> {
  for (const q of spec.queues) {
    await ch.deleteQueue(q.name);
    await ch.deleteQueue(deadLetterQueueName(q.name));
    for (let i = 1; i <= spec.retryDelaysMs.length; i++) await ch.deleteQueue(retryQueueName(q.name, i));
  }
  for (const exchange of spec.exchanges) await ch.deleteExchange(exchange);
}

// -------------------------------------------------------------- connection

export interface Rabbit {
  channel: ConfirmChannel;
  close(): Promise<void>;
}

export interface ConnectOptions {
  /**
   * Called once if the connection or channel is lost without a call to close(). Without it a
   * dropped connection would leave a service that looks alive but no longer consumes or publishes.
   */
  onLost?: (err: Error) => void;
}

const asError = (value: unknown, fallback: string) => (value instanceof Error ? value : new Error(fallback));

/** Connect and open a confirm channel (publishes resolve once the broker has the message). */
export async function connectRabbit(url: string, { onLost }: ConnectOptions = {}): Promise<Rabbit> {
  const connection = await amqp.connect(url);
  const channel = await connection.createConfirmChannel();

  let closing = false;
  let reported = false;
  const lost = (err: Error) => {
    if (closing || reported) return;
    reported = true;
    onLost?.(err);
  };
  // An 'error' event with no listener is thrown and kills the process.
  connection.on('error', (err: unknown) => lost(asError(err, 'RabbitMQ connection error')));
  connection.on('close', (err?: unknown) => lost(asError(err, 'RabbitMQ connection closed')));
  channel.on('error', (err: unknown) => lost(asError(err, 'RabbitMQ channel error')));
  channel.on('close', () => lost(new Error('RabbitMQ channel closed')));

  return {
    channel,
    async close() {
      closing = true;
      await channel.close().catch(() => undefined);
      await connection.close().catch(() => undefined);
    },
  };
}

// ----------------------------------------------------------------- messages

export type MessageInit = Pick<MessageEnvelope, 'type' | 'orderId' | 'correlationId' | 'causationId' | 'actor' | 'payload'>;

/** A Command or Reply envelope with a fresh message id and the current time. */
export function createMessage(init: MessageInit): MessageEnvelope {
  return { messageId: randomUUID(), schemaVersion: EVENT_SCHEMA_VERSION, occurredAt: new Date().toISOString(), ...init };
}

/** The command a reply answers. */
export type Answered = Pick<MessageEnvelope, 'messageId' | 'orderId' | 'correlationId'>;

/**
 * The outbox row for a Reply from `service` to a command: it carries the command's order and
 * correlation ids, names the command as its cause, and is routed by its type, so the two cannot disagree.
 */
export function createReplyRow<T extends string>(service: string, routingKeys: Record<T, string>, command: Answered, type: T, payload: unknown) {
  const message = createMessage({
    type,
    orderId: command.orderId,
    correlationId: command.correlationId,
    causationId: command.messageId,
    actor: { kind: 'system', id: service },
    payload,
  });
  return { destination: 'rabbit', routingKey: routingKeys[type], message };
}

// -------------------------------------------------------------- publishing

export interface PublishableMessage {
  messageId: string;
}

function publishConfirmed(ch: ConfirmChannel, exchange: string, routingKey: string, content: Buffer, options: amqp.Options.Publish) {
  return new Promise<void>((resolve, reject) => {
    ch.publish(exchange, routingKey, content, options, (err) => (err ? reject(err) : resolve()));
  });
}

export function publishMessage(ch: ConfirmChannel, exchange: string, routingKey: string, message: PublishableMessage): Promise<void> {
  return publishConfirmed(ch, exchange, routingKey, Buffer.from(JSON.stringify(message)), {
    persistent: true,
    contentType: 'application/json',
    messageId: message.messageId,
  });
}

/** An outbox publisher for the `rabbit` destination: sends each row to one exchange. */
export function rabbitPublisher(ch: ConfirmChannel, exchange: string): Publisher {
  return (row: OutboxRecord) => publishMessage(ch, exchange, row.routingKey, row.message as PublishableMessage);
}

// --------------------------------------------------------------- consuming

/**
 * A failure that trying again cannot fix: a message nobody can process. The consumer sends it straight
 * to the DLQ instead of through the retry tiers, so a bad message never waits out the delays.
 */
export class NonRetryableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'NonRetryableError';
  }
}

/** What parseMessage needs from a Zod schema, without depending on Zod. */
export interface MessageSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
}

/**
 * Read a Command or Reply off the queue. A message that cannot be read, because its schema version is not
 * supported, its type is unknown, or its shape is wrong, throws NonRetryableError: waiting will not mend it.
 */
export function parseMessage<T>(schema: MessageSchema<T>, raw: unknown): T {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new NonRetryableError('invalid message: not an object');
  const { schemaVersion, type } = raw as { schemaVersion?: unknown; type?: unknown };
  if (typeof schemaVersion === 'number' && schemaVersion !== EVENT_SCHEMA_VERSION) {
    throw new NonRetryableError(`unsupported schemaVersion ${schemaVersion}`);
  }
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const issues = result.error.issues;
  if (typeof type === 'string' && issues.some((i) => i.path.length === 1 && i.path[0] === 'type')) {
    throw new NonRetryableError(`unknown message type "${type}"`);
  }
  throw new NonRetryableError(`invalid message: ${issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
}

export interface DeliveryInfo {
  /** Failures so far: 0 on the first delivery. */
  attempt: number;
}

export interface ConsumeQueueOptions {
  channel: ConfirmChannel;
  queue: string;
  /** Name recorded on dead letters. */
  service: string;
  retryDelaysMs: number[];
  handler: (message: unknown, info: DeliveryInfo) => Promise<void>;
  prefetch?: number;
  /** Pause before a message the channel could not settle is handed back to the broker. */
  redeliveryDelayMs?: number;
  onError?: (err: unknown) => void;
  /** The broker cancelled this consumer (for example the queue was deleted): nothing will be delivered any more. */
  onCancel?: () => void;
}

export interface RunningConsumer {
  stop(): Promise<void>;
}

/**
 * Consume a work queue. A handler failure sends the message to the next retry tier;
 * after the last tier it goes to the DLQ with failure headers. Delivery is at-least-once:
 * a message is acknowledged only after its retry or dead-letter copy is safely published.
 */
export async function consumeQueue(opts: ConsumeQueueOptions): Promise<RunningConsumer> {
  const { channel: ch, queue, service, retryDelaysMs, handler, prefetch = 1, redeliveryDelayMs = 1000, onError, onCancel } = opts;
  await ch.prefetch(prefetch);

  async function reroute(msg: ConsumeMessage, attempt: number, err: unknown) {
    const failures = attempt + 1;
    // The routing key of the first delivery, kept through every retry: a retry copy is sent by queue name, which would hide it.
    const headers = { ...msg.properties.headers, 'x-attempt': failures, 'x-routing-key': msg.properties.headers?.['x-routing-key'] ?? msg.fields.routingKey };
    const base = { persistent: true, contentType: 'application/json', messageId: msg.properties.messageId, headers };
    if (failures <= retryDelaysMs.length && !(err instanceof NonRetryableError)) {
      await publishConfirmed(ch, '', retryQueueName(queue, failures), msg.content, base);
    } else {
      await publishConfirmed(ch, '', deadLetterQueueName(queue), msg.content, {
        ...base,
        headers: {
          ...headers,
          'x-failure-reason': err instanceof Error ? err.message : String(err),
          'x-failed-at': new Date().toISOString(),
          'x-failed-service': service,
          'x-original-queue': queue,
        },
      });
    }
  }

  /** A body that is not JSON can never be read, so it is not retried. */
  function parseBody(msg: ConsumeMessage): unknown {
    try {
      return JSON.parse(msg.content.toString());
    } catch (err) {
      throw new NonRetryableError(`unreadable message body: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }

  /**
   * Settle one delivery. The handler's outcome decides the route; acking is separate, so an
   * ack that fails after a successful handler never turns into a retry copy: the broker
   * redelivers the unacknowledged message itself.
   */
  async function settle(msg: ConsumeMessage): Promise<void> {
    const attempt = Number(msg.properties.headers?.['x-attempt'] ?? 0);
    let failure: { err: unknown } | undefined;
    try {
      await handler(parseBody(msg), { attempt });
    } catch (err) {
      failure = { err };
    }
    try {
      if (failure) await reroute(msg, attempt, failure.err);
      ch.ack(msg);
    } catch (err) {
      // The channel is gone or the broker refused the retry/dead-letter copy: hand the message
      // back after a pause, so a persistent fault cannot spin this loop.
      onError?.(err);
      await new Promise((r) => setTimeout(r, redeliveryDelayMs));
      try {
        ch.nack(msg, false, true);
      } catch {
        // Channel closed: the broker requeues unacknowledged messages by itself.
      }
    }
  }

  const inFlight = new Set<Promise<void>>();
  const { consumerTag } = await ch.consume(
    queue,
    (msg) => {
      if (!msg) {
        onCancel?.();
        return;
      }
      const done = settle(msg).finally(() => inFlight.delete(done));
      inFlight.add(done);
    },
    { noAck: false },
  );

  return {
    async stop() {
      await ch.cancel(consumerTag).catch(() => undefined);
      await Promise.allSettled([...inFlight]);
    },
  };
}

// ------------------------------------------------------------------- inbox

export const inboxMigration: Migration = {
  name: '0000_inbox',
  sql: `
    CREATE TABLE inbox (
      consumer     text        NOT NULL,
      message_id   text        NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (consumer, message_id)
    );
  `,
};

/**
 * Run `work` at most once per (consumer, messageId). The inbox row and the work commit in
 * one transaction, so a duplicate delivery finds the row and is acknowledged silently.
 */
export async function processOnce(
  pool: Pool,
  consumer: string,
  messageId: string,
  work: (client: PoolClient) => Promise<void>,
): Promise<'processed' | 'duplicate'> {
  return withTransaction(pool, async (client) => {
    const claimed = await client.query(
      'INSERT INTO inbox (consumer, message_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [consumer, messageId],
    );
    if (claimed.rowCount === 0) return 'duplicate';
    await work(client);
    return 'processed';
  });
}

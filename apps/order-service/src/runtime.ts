import type { Pool } from '@dop/db';
import { consumeQueue, declareTopology, rabbitPublisher, type Rabbit, type SystemTopology } from '@dop/messaging';
import { createRelay, type Publisher } from '@dop/outbox';
import type { Redis } from 'ioredis';
import type { Catalogue } from './domain/catalogue';
import { seedCatalogue } from './domain/catalogue';
import { createDeadlineHandler, createDeadlineQueue, paymentDeadline, reservationDeadline, schedulePublisher, startDeadlineWorker } from './deadline';
import { createReplyHandler } from './replies';

export interface OrderRuntimeOptions {
  pool: Pool;
  rabbit: Rabbit;
  topology: SystemTopology;
  /** Publishes outbox rows for the `stream` destination (the Redis Stream). */
  streamPublisher: Publisher;
  /** Redis for the BullMQ deadline queues; it needs `maxRetriesPerRequest: null`. */
  bullConnection: Redis;
  bullPrefix?: string;
  /** How long a payment may take to answer before its order expires. */
  paymentDeadlineMs?: number;
  /** How long a stock reservation may take to be answered before its order ends without it. */
  reservationDeadlineMs?: number;
  /** First delay between attempts of a failed deadline job; it doubles each time. */
  deadlineBackoffMs?: number;
  catalogue?: Catalogue;
  relayPollMs?: number;
  onError?: (err: unknown) => void;
  /** The broker consumer is gone: the service cannot work until restarted. */
  onLost?: (err: Error) => void;
}

export interface RunningOrderRuntime {
  stop(): Promise<void>;
}

/** Wire the background side: the outbox relay, the reply consumer and a worker per step deadline. */
export async function startOrderRuntime({
  pool,
  rabbit,
  topology,
  streamPublisher,
  bullConnection,
  bullPrefix,
  paymentDeadlineMs = 30_000,
  reservationDeadlineMs = 60_000,
  deadlineBackoffMs,
  catalogue = seedCatalogue,
  relayPollMs = 200,
  onError,
  onLost,
}: OrderRuntimeOptions): Promise<RunningOrderRuntime> {
  await declareTopology(rabbit.channel, topology.spec);

  const deadlines = [
    { step: reservationDeadline, delayMs: reservationDeadlineMs },
    { step: paymentDeadline, delayMs: paymentDeadlineMs },
  ].map(({ step, delayMs }) => {
    const queue = createDeadlineQueue({ step, connection: bullConnection, prefix: bullPrefix });
    return { step, queue, publish: schedulePublisher(queue, { step, delayMs, backoffMs: deadlineBackoffMs }) };
  });
  const schedule: Publisher = async (row) => {
    const deadline = deadlines.find(({ step }) => step.queue === row.routingKey);
    if (!deadline) throw new Error(`No job queue "${row.routingKey}" to schedule on`);
    await deadline.publish(row);
  };

  // Exactly one relay per service: a second instance would break per-stream ordering.
  const relay = createRelay({
    pool,
    pollMs: relayPollMs,
    publishers: {
      stream: streamPublisher,
      rabbit: rabbitPublisher(rabbit.channel, topology.exchanges.commands),
      schedule,
    },
    onError,
  });
  relay.start();

  const handleReply = createReplyHandler({ pool, catalogue });
  const consumer = await consumeQueue({
    channel: rabbit.channel,
    queue: topology.queues.orderReplies,
    service: 'order-service',
    retryDelaysMs: topology.spec.retryDelaysMs,
    onCancel: () => onLost?.(new Error(`RabbitMQ cancelled the consumer of ${topology.queues.orderReplies}`)),
    handler: handleReply,
  });

  const deadlineWorkers = deadlines.map(({ step }) => {
    const worker = startDeadlineWorker({ step, connection: bullConnection, prefix: bullPrefix, handler: createDeadlineHandler({ step, pool, catalogue }) });
    worker.on('error', (err) => onError?.(err));
    return worker;
  });

  return {
    async stop() {
      await Promise.all(deadlineWorkers.map((worker) => worker.close()));
      await consumer.stop();
      await relay.stop();
      await Promise.all(deadlines.map(({ queue }) => queue.close()));
      await rabbit.close();
    },
  };
}

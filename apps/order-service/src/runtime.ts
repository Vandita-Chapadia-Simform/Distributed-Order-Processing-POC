import type { Pool } from '@dop/db';
import { consumeQueue, declareTopology, rabbitPublisher, type Rabbit, type SystemTopology } from '@dop/messaging';
import { createRelay, type Publisher } from '@dop/outbox';
import type { Redis } from 'ioredis';
import type { Catalogue } from './domain/catalogue';
import { seedCatalogue } from './domain/catalogue';
import { createDeadlineHandler, createDeadlineQueue, schedulePublisher, startDeadlineWorker } from './deadline';
import { createReplyHandler } from './replies';

export interface OrderRuntimeOptions {
  pool: Pool;
  rabbit: Rabbit;
  topology: SystemTopology;
  /** Publishes outbox rows for the `stream` destination (the Redis Stream). */
  streamPublisher: Publisher;
  /** Redis for the BullMQ deadline queue; it needs `maxRetriesPerRequest: null`. */
  bullConnection: Redis;
  bullPrefix?: string;
  /** How long a payment may take to answer before its order expires. */
  paymentDeadlineMs?: number;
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

/** Wire the background side: the outbox relay, the reply consumer and the Payment deadline worker. */
export async function startOrderRuntime({
  pool,
  rabbit,
  topology,
  streamPublisher,
  bullConnection,
  bullPrefix,
  paymentDeadlineMs = 30_000,
  deadlineBackoffMs,
  catalogue = seedCatalogue,
  relayPollMs = 200,
  onError,
  onLost,
}: OrderRuntimeOptions): Promise<RunningOrderRuntime> {
  await declareTopology(rabbit.channel, topology.spec);

  const deadlineQueue = createDeadlineQueue({ connection: bullConnection, prefix: bullPrefix });

  // Exactly one relay per service: a second instance would break per-stream ordering.
  const relay = createRelay({
    pool,
    pollMs: relayPollMs,
    publishers: {
      stream: streamPublisher,
      rabbit: rabbitPublisher(rabbit.channel, topology.exchanges.commands),
      schedule: schedulePublisher(deadlineQueue, { delayMs: paymentDeadlineMs, backoffMs: deadlineBackoffMs }),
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

  const deadlineWorker = startDeadlineWorker({
    connection: bullConnection,
    prefix: bullPrefix,
    handler: createDeadlineHandler({ pool, catalogue }),
  });
  deadlineWorker.on('error', (err) => onError?.(err));

  return {
    async stop() {
      await deadlineWorker.close();
      await consumer.stop();
      await relay.stop();
      await deadlineQueue.close();
      await rabbit.close();
    },
  };
}

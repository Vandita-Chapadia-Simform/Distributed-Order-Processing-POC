import type { Pool } from '@dop/db';
import { consumeQueue, declareTopology, rabbitPublisher, type Rabbit, type SystemTopology } from '@dop/messaging';
import { createRelay, type Publisher } from '@dop/outbox';
import type { Catalogue } from './domain/catalogue';
import { seedCatalogue } from './domain/catalogue';
import { createReplyHandler } from './replies';

export interface OrderRuntimeOptions {
  pool: Pool;
  rabbit: Rabbit;
  topology: SystemTopology;
  /** Publishes outbox rows for the `stream` destination (the Redis Stream). */
  streamPublisher: Publisher;
  catalogue?: Catalogue;
  relayPollMs?: number;
  onError?: (err: unknown) => void;
  /** The broker consumer is gone: the service cannot work until restarted. */
  onLost?: (err: Error) => void;
}

export interface RunningOrderRuntime {
  stop(): Promise<void>;
}

/** Wire the background side: the outbox relay and the reply consumer. */
export async function startOrderRuntime({
  pool,
  rabbit,
  topology,
  streamPublisher,
  catalogue = seedCatalogue,
  relayPollMs = 200,
  onError,
  onLost,
}: OrderRuntimeOptions): Promise<RunningOrderRuntime> {
  await declareTopology(rabbit.channel, topology.spec);

  // Exactly one relay per service: a second instance would break per-stream ordering.
  const relay = createRelay({
    pool,
    pollMs: relayPollMs,
    publishers: { stream: streamPublisher, rabbit: rabbitPublisher(rabbit.channel, topology.exchanges.commands) },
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

  return {
    async stop() {
      await consumer.stop();
      await relay.stop();
      await rabbit.close();
    },
  };
}

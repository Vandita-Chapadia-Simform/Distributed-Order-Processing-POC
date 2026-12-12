import { reserveStockSchema } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { consumeQueue, declareTopology, processOnce, rabbitPublisher, type Rabbit, type SystemTopology } from '@dop/messaging';
import { createRelay } from '@dop/outbox';
import { reserveStock } from './reserve';

export interface InventoryOptions {
  pool: Pool;
  rabbit: Rabbit;
  topology: SystemTopology;
  relayPollMs?: number;
  onError?: (err: unknown) => void;
  /** The broker connection or the commands consumer is gone: the service cannot work until restarted. */
  onLost?: (err: Error) => void;
}

export interface RunningInventory {
  stop(): Promise<void>;
}

/** Wire the service: declare the topology, consume reserve commands, relay replies. */
export async function startInventory({ pool, rabbit, topology, relayPollMs = 200, onError, onLost }: InventoryOptions): Promise<RunningInventory> {
  await declareTopology(rabbit.channel, topology.spec);

  // Exactly one relay per service: a second instance would break per-stream ordering.
  const relay = createRelay({
    pool,
    pollMs: relayPollMs,
    publishers: { rabbit: rabbitPublisher(rabbit.channel, topology.exchanges.replies) },
    onError,
  });
  relay.start();

  const consumer = await consumeQueue({
    channel: rabbit.channel,
    queue: topology.queues.inventoryCommands,
    service: 'inventory-service',
    retryDelaysMs: topology.spec.retryDelaysMs,
    onCancel: () => onLost?.(new Error(`RabbitMQ cancelled the consumer of ${topology.queues.inventoryCommands}`)),
    handler: async (raw) => {
      const command = reserveStockSchema.parse(raw);
      await processOnce(pool, 'inventory-service', command.messageId, (client) => reserveStock(client, command));
    },
  });

  return {
    async stop() {
      await consumer.stop();
      await relay.stop();
      await rabbit.close();
    },
  };
}

import { commitStockSchema, releaseStockSchema, reserveStockSchema } from '@dop/contracts';
import type { Pool, PoolClient } from '@dop/db';
import { consumeQueue, declareTopology, parseMessage, processOnce, rabbitPublisher, type Rabbit, type SystemTopology } from '@dop/messaging';
import { createRelay } from '@dop/outbox';
import { z } from 'zod';
import { commitStock } from './commit';
import { releaseStock } from './release';
import { reserveStock } from './reserve';

const commandSchema = z.discriminatedUnion('type', [reserveStockSchema, commitStockSchema, releaseStockSchema]);
type Command = z.infer<typeof commandSchema>;

/** Route a command to its handler. A command type added to commandSchema fails to compile until it is handled here. */
function handle(client: PoolClient, command: Command): Promise<void> {
  switch (command.type) {
    case 'ReserveStock':
      return reserveStock(client, command);
    case 'CommitStock':
      return commitStock(client, command);
    case 'ReleaseStock':
      return releaseStock(client, command);
    default: {
      const unhandled: never = command;
      throw new Error(`Unhandled command: ${JSON.stringify(unhandled)}`);
    }
  }
}

export interface InventoryOptions {
  pool: Pool;
  rabbit: Rabbit;
  topology: SystemTopology;
  relayPollMs?: number;
  /**
   * Hold every CommitStock this long before handling it (0 = no delay). A demo lever like payment's TIMEOUT_REPLY_MS:
   * it keeps an order Paid for a moment, so a cancel after payment can be shown on purpose. Commands are handled one at
   * a time, so the hold delays every command queued behind the commit too: for demos and tests, never for load.
   */
  commitDelayMs?: number;
  onError?: (err: unknown) => void;
  /** The broker connection or the commands consumer is gone: the service cannot work until restarted. */
  onLost?: (err: Error) => void;
}

export interface RunningInventory {
  stop(): Promise<void>;
}

/** Wire the service: declare the topology, consume reserve commands, relay replies. */
export async function startInventory({ pool, rabbit, topology, relayPollMs = 200, commitDelayMs = 0, onError, onLost }: InventoryOptions): Promise<RunningInventory> {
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
      const command = parseMessage(commandSchema, raw);
      if (command.type === 'CommitStock' && commitDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, commitDelayMs));
      await processOnce(pool, 'inventory-service', command.messageId, (client) => handle(client, command));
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

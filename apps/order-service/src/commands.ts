import { randomUUID } from 'node:crypto';
import { EVENT_SCHEMA_VERSION, routingKeys, type MessageEnvelope } from '@dop/contracts';
import type { Queryable } from '@dop/db';
import { enqueue } from '@dop/outbox';
import type { OrderSagaCommand } from './domain/saga';

const SERVICE = 'order-service';

export interface CommandContext {
  orderId: string;
  /** The event or reply that made the saga send these commands. */
  causationId: string;
}

function toMessage(command: OrderSagaCommand, { orderId, causationId }: CommandContext): { routingKey: string; message: MessageEnvelope } {
  switch (command.type) {
    case 'ReserveStock':
      return {
        routingKey: routingKeys.reserveStock,
        message: {
          messageId: randomUUID(),
          schemaVersion: EVENT_SCHEMA_VERSION,
          type: 'ReserveStock',
          orderId,
          correlationId: orderId,
          causationId,
          occurredAt: new Date().toISOString(),
          actor: { kind: 'system', id: SERVICE },
          payload: { lines: command.lines },
        },
      };
  }
}

/** Queue saga commands for RabbitMQ in the caller's transaction, after the events that caused them. */
export async function enqueueSagaCommands(db: Queryable, commands: OrderSagaCommand[], ctx: CommandContext): Promise<void> {
  await enqueue(
    db,
    commands.map((c) => {
      const { routingKey, message } = toMessage(c, ctx);
      return { destination: 'rabbit', routingKey, message };
    }),
  );
}

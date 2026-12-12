import { PAYMENT_DEADLINE_QUEUE, paymentRoutingKeys, routingKeys } from '@dop/contracts';
import type { Queryable } from '@dop/db';
import { createMessage } from '@dop/messaging';
import { enqueue, type OutboxRow } from '@dop/outbox';
import type { OrderSagaCommand } from './domain/saga';

const SERVICE = 'order-service';

export interface CommandContext {
  orderId: string;
  /** The event or reply that made the saga send these commands. */
  causationId: string;
}

/** Where a saga command goes and what it carries. A command type added to the saga fails to compile until it is mapped here. */
function route(command: OrderSagaCommand): { routingKey: string; payload: unknown } {
  switch (command.type) {
    case 'ReserveStock':
      return { routingKey: routingKeys.reserveStock, payload: { lines: command.lines } };
    case 'ChargePayment':
      return { routingKey: paymentRoutingKeys.chargePayment, payload: { amount: command.amount, simulate: command.simulate } };
    case 'CommitStock':
      return { routingKey: routingKeys.commitStock, payload: { reservationId: command.reservationId } };
    case 'ReleaseStock':
      return { routingKey: routingKeys.releaseStock, payload: { reservationId: command.reservationId } };
    case 'RefundPayment':
      return { routingKey: paymentRoutingKeys.refundPayment, payload: { paymentId: command.paymentId, amount: command.amount } };
    default: {
      const unhandled: never = command;
      throw new Error(`Unhandled saga command: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * Queue saga commands for RabbitMQ in the caller's transaction, after the events that caused them.
 * Sending a charge also schedules the Payment deadline of the order, through the `schedule` destination.
 */
export async function enqueueSagaCommands(db: Queryable, commands: OrderSagaCommand[], { orderId, causationId }: CommandContext): Promise<void> {
  const rows = commands.flatMap((command): OutboxRow[] => {
    const { routingKey, payload } = route(command);
    const message = createMessage({
      type: command.type,
      orderId,
      correlationId: orderId,
      causationId,
      actor: { kind: 'system', id: SERVICE },
      payload,
    });
    const send: OutboxRow = { destination: 'rabbit', routingKey, message };
    return command.type === 'ChargePayment' ? [send, { destination: 'schedule', routingKey: PAYMENT_DEADLINE_QUEUE, message: { orderId } }] : [send];
  });
  await enqueue(db, rows);
}

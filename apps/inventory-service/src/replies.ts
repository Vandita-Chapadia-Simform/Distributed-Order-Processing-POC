import { routingKeys, type MessageEnvelope, type MissingLine } from '@dop/contracts';
import { createMessage } from '@dop/messaging';

const SERVICE = 'inventory-service';

type ReplyBody =
  | { type: 'StockReserved'; payload: { reservationId: string } }
  | { type: 'OutOfStock'; payload: { missingLines: MissingLine[] } }
  | { type: 'StockCommitted'; payload: { reservationId: string } };

const replyRoutingKeys = {
  StockReserved: routingKeys.stockReserved,
  OutOfStock: routingKeys.outOfStock,
  StockCommitted: routingKeys.stockCommitted,
} as const;

/** The command a reply answers. */
type Answered = Pick<MessageEnvelope, 'messageId' | 'orderId' | 'correlationId'>;

/** The outbox row for a reply to a command; the type decides the routing key, so the two cannot disagree. */
export function replyRow(command: Answered, { type, payload }: ReplyBody) {
  const message = createMessage({
    type,
    orderId: command.orderId,
    correlationId: command.correlationId,
    causationId: command.messageId,
    actor: { kind: 'system', id: SERVICE },
    payload,
  });
  return { destination: 'rabbit', routingKey: replyRoutingKeys[type], message };
}

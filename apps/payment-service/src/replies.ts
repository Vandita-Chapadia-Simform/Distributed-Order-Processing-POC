import { paymentRoutingKeys, type MessageEnvelope } from '@dop/contracts';
import { createMessage } from '@dop/messaging';

const SERVICE = 'payment-service';

type ReplyBody =
  | { type: 'PaymentSucceeded'; payload: { paymentId: string; amount: number } }
  | { type: 'PaymentDeclined'; payload: { reason: string } };

const replyRoutingKeys = {
  PaymentSucceeded: paymentRoutingKeys.paymentSucceeded,
  PaymentDeclined: paymentRoutingKeys.paymentDeclined,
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

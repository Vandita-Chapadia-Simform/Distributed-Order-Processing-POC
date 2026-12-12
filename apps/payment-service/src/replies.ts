import { paymentRoutingKeys } from '@dop/contracts';
import { createReplyRow, type Answered } from '@dop/messaging';

type ReplyBody =
  | { type: 'PaymentSucceeded'; payload: { paymentId: string; amount: number } }
  | { type: 'PaymentDeclined'; payload: { reason: string } }
  | { type: 'PaymentRefunded'; payload: { paymentId: string } };

const replyRoutingKeys = {
  PaymentSucceeded: paymentRoutingKeys.paymentSucceeded,
  PaymentDeclined: paymentRoutingKeys.paymentDeclined,
  PaymentRefunded: paymentRoutingKeys.paymentRefunded,
} as const;

/** The outbox row for a reply to a command. */
export const replyRow = (command: Answered, { type, payload }: ReplyBody) =>
  createReplyRow('payment-service', replyRoutingKeys, command, type, payload);

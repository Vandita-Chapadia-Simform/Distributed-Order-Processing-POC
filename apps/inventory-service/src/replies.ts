import { routingKeys, type MissingLine } from '@dop/contracts';
import { createReplyRow, type Answered } from '@dop/messaging';

type ReplyBody =
  | { type: 'StockReserved'; payload: { reservationId: string } }
  | { type: 'OutOfStock'; payload: { missingLines: MissingLine[] } }
  | { type: 'StockCommitted'; payload: { reservationId: string } }
  | { type: 'StockReleased'; payload: { reservationId: string } };

const replyRoutingKeys = {
  StockReserved: routingKeys.stockReserved,
  OutOfStock: routingKeys.outOfStock,
  StockCommitted: routingKeys.stockCommitted,
  StockReleased: routingKeys.stockReleased,
} as const;

/** The outbox row for a reply to a command. */
export const replyRow = (command: Answered, { type, payload }: ReplyBody) =>
  createReplyRow('inventory-service', replyRoutingKeys, command, type, payload);

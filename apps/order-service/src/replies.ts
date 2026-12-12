import {
  outOfStockReplySchema,
  paymentDeclinedReplySchema,
  paymentRefundedReplySchema,
  paymentSucceededReplySchema,
  stockCommittedReplySchema,
  stockReleasedReplySchema,
  stockReservedReplySchema,
} from '@dop/contracts';
import type { Pool } from '@dop/db';
import { parseMessage, processOnce } from '@dop/messaging';
import { z } from 'zod';
import { enqueueSagaCommands } from './commands';
import type { Catalogue } from './domain/catalogue';
import { decide, DomainError, fold, type OrderCommand, type OrderEvent } from './domain/order';
import { nextCommands } from './domain/saga';
import { appendEvents, readStream } from './eventstore';

const replySchema = z.discriminatedUnion('type', [
  stockReservedReplySchema,
  outOfStockReplySchema,
  paymentSucceededReplySchema,
  paymentDeclinedReplySchema,
  stockCommittedReplySchema,
  stockReleasedReplySchema,
  paymentRefundedReplySchema,
]);
type Reply = z.infer<typeof replySchema>;

/** What a reply means to the Order. A reply type added to replySchema fails to compile until it is handled here. */
function toCommand(reply: Reply): OrderCommand {
  switch (reply.type) {
    case 'StockReserved':
      return { type: 'RecordStockReserved', reservationId: reply.payload.reservationId };
    case 'OutOfStock':
      return { type: 'RecordOutOfStock', missingLines: reply.payload.missingLines };
    case 'PaymentSucceeded':
      return { type: 'RecordPaymentSucceeded', paymentId: reply.payload.paymentId, amount: reply.payload.amount };
    case 'StockCommitted':
      return { type: 'RecordStockCommitted', reservationId: reply.payload.reservationId };
    case 'PaymentDeclined':
      return { type: 'RecordPaymentDeclined', reason: reply.payload.reason };
    case 'StockReleased':
      return { type: 'RecordStockReleased', reservationId: reply.payload.reservationId };
    case 'PaymentRefunded':
      return { type: 'RecordPaymentRefunded', paymentId: reply.payload.paymentId };
    default: {
      const unhandled: never = reply;
      throw new Error(`Unhandled reply: ${JSON.stringify(unhandled)}`);
    }
  }
}

export interface ReplyHandlerDeps {
  pool: Pool;
  catalogue: Catalogue;
}

/**
 * Handle one Reply from the order.replies queue. The inbox row, the new events and any
 * next commands commit in one transaction, so a duplicate delivery changes nothing and a
 * failure leaves everything for the retry.
 */
export function createReplyHandler({ pool, catalogue }: ReplyHandlerDeps) {
  return async (raw: unknown): Promise<void> => {
    const reply = parseMessage(replySchema, raw);
    await processOnce(pool, 'order-service', reply.messageId, async (client) => {
      const history = await readStream(client, reply.orderId);
      const state = fold(reply.orderId, history.map((e) => ({ type: e.type, payload: e.payload }) as OrderEvent));
      if (!state) throw new DomainError('order_not_found', `No such order ${reply.orderId}`);

      const events = decide(state, toCommand(reply), catalogue);
      if (events.length === 0) return; // duplicate or late reply: nothing to record

      await appendEvents(client, {
        streamId: reply.orderId,
        expectedVersion: state.version,
        events,
        actor: reply.actor,
        correlationId: reply.correlationId,
        causationId: reply.messageId,
      });
      await enqueueSagaCommands(client, nextCommands(state, events), { orderId: reply.orderId, causationId: reply.messageId });
    });
  };
}

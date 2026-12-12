import { outOfStockReplySchema, stockReservedReplySchema } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { processOnce } from '@dop/messaging';
import { z } from 'zod';
import { enqueueSagaCommands } from './commands';
import type { Catalogue } from './domain/catalogue';
import { decide, fold, type OrderCommand, type OrderEvent } from './domain/order';
import { nextCommands } from './domain/saga';
import { appendEvents, readStream } from './eventstore';

const replySchema = z.discriminatedUnion('type', [stockReservedReplySchema, outOfStockReplySchema]);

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
    const reply = replySchema.parse(raw);
    await processOnce(pool, 'order-service', reply.messageId, async (client) => {
      const history = await readStream(client, reply.orderId);
      const state = fold(reply.orderId, history.map((e) => ({ type: e.type, payload: e.payload }) as OrderEvent));

      const command: OrderCommand =
        reply.type === 'StockReserved'
          ? { type: 'RecordStockReserved', reservationId: reply.payload.reservationId }
          : { type: 'RecordOutOfStock', missingLines: reply.payload.missingLines };

      const events = decide(state, command, catalogue);
      if (events.length === 0) return; // duplicate or late reply: nothing to record

      await appendEvents(client, {
        streamId: reply.orderId,
        expectedVersion: state!.version,
        events,
        actor: reply.actor,
        correlationId: reply.correlationId,
        causationId: reply.messageId,
      });
      await enqueueSagaCommands(client, nextCommands(state, events), { orderId: reply.orderId, causationId: reply.messageId });
    });
  };
}

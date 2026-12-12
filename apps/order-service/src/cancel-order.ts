import { type Actor } from '@dop/contracts';
import { withTransaction, type Pool } from '@dop/db';
import { enqueueSagaCommands } from './commands';
import type { Catalogue } from './domain/catalogue';
import { decide, DomainError, fold, type OrderEvent } from './domain/order';
import { nextCommands } from './domain/saga';
import { appendEvents, ConcurrencyError, readStream } from './eventstore';

export interface CancelOrderInput {
  orderId: string;
  reason: string;
  /** Who asked; defaults to the customer who placed the order. */
  customerId?: string;
}

export type CancelOrderUseCase = (input: CancelOrderInput) => Promise<{ orderId: string }>;

export interface CancelOrderDeps {
  pool: Pool;
  catalogue: Catalogue;
  /** How many times a lost version check is re-decided before giving up. */
  attempts?: number;
}

/**
 * Cancel an order. The order may be waiting for a reply while this runs; if that reply lands first, the
 * version check fails here, and the cancel is decided again against the order as it now is. Exactly one of
 * the two is recorded first, so no compensation is lost or doubled. Cancelling an order that is already
 * being cancelled changes nothing.
 */
export function createCancelOrder({ pool, catalogue, attempts = 5 }: CancelOrderDeps): CancelOrderUseCase {
  async function attempt({ orderId, reason, customerId }: CancelOrderInput): Promise<void> {
    await withTransaction(pool, async (client) => {
      const history = await readStream(client, orderId);
      const state = fold(orderId, history.map((e) => ({ type: e.type, payload: e.payload }) as OrderEvent));
      if (!state) throw new DomainError('order_not_found', `No such order ${orderId}`);

      const events = decide(state, { type: 'RequestCancellation', reason }, catalogue);
      if (events.length === 0) return; // already cancelling

      const actor: Actor = { kind: 'customer', id: customerId ?? state.customerId };
      const causationId = history.at(-1)?.eventId ?? null;
      await appendEvents(client, { streamId: orderId, expectedVersion: state.version, events, actor, correlationId: orderId, causationId });
      await enqueueSagaCommands(client, nextCommands(state, events), { orderId, causationId: causationId ?? orderId });
    });
  }

  return async (input) => {
    for (let n = 1; ; n++) {
      try {
        await attempt(input);
        return { orderId: input.orderId };
      } catch (err) {
        if (!(err instanceof ConcurrencyError) || n >= attempts) throw err;
      }
    }
  };
}

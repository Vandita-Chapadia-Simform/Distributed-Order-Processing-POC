import { ANONYMOUS_CUSTOMER_ID, type SimulationMode } from '@dop/contracts';
import { withTransaction, type Pool } from '@dop/db';
import { randomUUID } from 'node:crypto';
import type { Catalogue } from './domain/catalogue';
import { decide, type PlaceOrder } from './domain/order';
import { appendEvents } from './eventstore';

export interface PlaceOrderInput {
  idempotencyKey: string;
  customerId?: string;
  lines: { sku: string; qty: number }[];
  simulate: SimulationMode;
}

export type PlaceOrderUseCase = (input: PlaceOrderInput) => Promise<{ orderId: string }>;

export interface PlaceOrderDeps {
  pool: Pool;
  catalogue: Catalogue;
  newId?: () => string;
}

/**
 * Place an order. The idempotency key, the event and its outbox rows commit in one
 * transaction; a repeated key returns the original order id and writes nothing.
 */
export function createPlaceOrder({ pool, catalogue, newId = randomUUID }: PlaceOrderDeps): PlaceOrderUseCase {
  return ({ idempotencyKey, customerId = ANONYMOUS_CUSTOMER_ID, lines, simulate }) =>
    withTransaction(pool, async (client) => {
      const orderId = newId();
      const claimed = await client.query<{ order_id: string }>(
        'INSERT INTO idempotency_keys (key, order_id) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING RETURNING order_id',
        [idempotencyKey, orderId],
      );
      if (claimed.rowCount === 0) {
        // A concurrent request holding the same key blocks the insert above until it commits.
        const existing = await client.query<{ order_id: string }>('SELECT order_id FROM idempotency_keys WHERE key = $1', [
          idempotencyKey,
        ]);
        return { orderId: existing.rows[0]!.order_id };
      }

      const command: PlaceOrder = { type: 'PlaceOrder', orderId, customerId, lines, simulate };
      await appendEvents(client, {
        streamId: orderId,
        expectedVersion: 0,
        events: decide(null, command, catalogue),
        actor: { kind: 'customer', id: customerId },
        correlationId: orderId,
        causationId: idempotencyKey,
      });
      return { orderId };
    });
}

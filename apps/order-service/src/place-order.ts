import { ANONYMOUS_CUSTOMER_ID, type SimulationMode } from '@dop/contracts';
import { withTransaction, type Pool } from '@dop/db';
import { createHash, randomUUID } from 'node:crypto';
import type { Catalogue } from './domain/catalogue';
import { enqueueSagaCommands } from './commands';
import { decide, type PlaceOrder } from './domain/order';
import { nextCommands } from './domain/saga';
import { appendEvents } from './eventstore';

export interface PlaceOrderInput {
  idempotencyKey: string;
  customerId?: string;
  lines: { sku: string; qty: number }[];
  simulate: SimulationMode;
}

/** The same Idempotency-Key was sent with a different request. */
export class IdempotencyKeyReusedError extends Error {
  constructor(key: string) {
    super(`Idempotency-Key ${key} was already used for a different request`);
    this.name = 'IdempotencyKeyReusedError';
  }
}

function fingerprint({ customerId, lines, simulate }: Pick<PlaceOrderInput, 'customerId' | 'lines' | 'simulate'>): string {
  return createHash('sha256').update(JSON.stringify({ customerId, lines, simulate })).digest('hex');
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
      const requestHash = fingerprint({ customerId, lines, simulate });
      const claimed = await client.query<{ order_id: string }>(
        'INSERT INTO idempotency_keys (key, order_id, request_hash) VALUES ($1, $2, $3) ON CONFLICT (key) DO NOTHING RETURNING order_id',
        [idempotencyKey, orderId, requestHash],
      );
      if (claimed.rowCount === 0) {
        // A concurrent request holding the same key blocks the insert above until it commits.
        const existing = await client.query<{ order_id: string; request_hash: string | null }>(
          'SELECT order_id, request_hash FROM idempotency_keys WHERE key = $1',
          [idempotencyKey],
        );
        const row = existing.rows[0]!;
        if (row.request_hash !== null && row.request_hash !== requestHash) throw new IdempotencyKeyReusedError(idempotencyKey);
        return { orderId: row.order_id };
      }

      const command: PlaceOrder = { type: 'PlaceOrder', orderId, customerId, lines, simulate };
      const events = decide(null, command, catalogue);
      const [placed] = await appendEvents(client, {
        streamId: orderId,
        expectedVersion: 0,
        events,
        actor: { kind: 'customer', id: customerId },
        correlationId: orderId,
        causationId: idempotencyKey,
      });
      // The saga's first command, queued after the event in the same transaction.
      await enqueueSagaCommands(client, nextCommands(null, events), { orderId, causationId: placed!.eventId });
      return { orderId };
    });
}

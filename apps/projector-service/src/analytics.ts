import { orderPlacedPayloadSchema, type CustomerStats } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { readPayload } from '@dop/streams';
import { withCheckpoint, type ReadModel } from './projection';

/** What each customer has ordered, from OrderPlaced. Every other event only advances the checkpoint. */
export const analyticsModel: ReadModel = {
  name: 'analytics',
  tables: ['customer_stats', 'analytics_checkpoint'],
  handle: (pool, event) =>
    withCheckpoint(pool, 'analytics_checkpoint', event, async (client) => {
      if (event.type !== 'OrderPlaced') return;
      const placed = readPayload(orderPlacedPayloadSchema, event);
      await client.query(
        `INSERT INTO customer_stats (customer_id, orders_placed, total_placed_cents) VALUES ($1, 1, $2)
         ON CONFLICT (customer_id) DO UPDATE SET orders_placed = customer_stats.orders_placed + 1,
                                                 total_placed_cents = customer_stats.total_placed_cents + $2`,
        [placed.customerId, placed.totalCents],
      );
    }),
};

/** One customer's totals, or null when no order of theirs has been seen. */
export async function readCustomerStats(pool: Pool, customerId: string): Promise<CustomerStats | null> {
  const { rows } = await pool.query<{ orders_placed: string; total_placed_cents: string }>('SELECT * FROM customer_stats WHERE customer_id = $1', [customerId]);
  if (!rows[0]) return null;
  return { customerId, ordersPlaced: Number(rows[0].orders_placed), totalPlacedCents: Number(rows[0].total_placed_cents) };
}

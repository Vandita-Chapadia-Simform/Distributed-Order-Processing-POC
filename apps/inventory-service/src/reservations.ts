import type { PoolClient } from '@dop/db';

export type ReservationStatus = 'reserved' | 'committed' | 'released';

export interface Reservation {
  order_id: string;
  status: ReservationStatus;
  lines: { sku: string; qty: number }[];
}

/**
 * Load a reservation for update, checking it belongs to the order that is acting on it.
 * A reservation that is missing or someone else's is a failure, so the command is retried and
 * then dead-lettered for an operator.
 */
export async function lockReservation(client: PoolClient, reservationId: string, orderId: string): Promise<Reservation> {
  const found = await client.query<Reservation>(
    'SELECT order_id, status, lines FROM reservations WHERE reservation_id = $1 FOR UPDATE',
    [reservationId],
  );
  const reservation = found.rows[0];
  if (!reservation || reservation.order_id !== orderId) {
    throw new Error(`No reservation ${reservationId} for order ${orderId}`);
  }
  return reservation;
}

/**
 * Take each line's quantity out of `reserved`, and also out of `onHand` when it leaves for good (a commit). Rows are locked in
 * SKU order, as reserving does, so concurrent reservations, commits and releases cannot deadlock.
 */
export async function moveStock(
  client: PoolClient,
  lines: { sku: string; qty: number }[],
  { onHand, reserved }: { onHand: 0 | -1; reserved: -1 },
): Promise<void> {
  const ordered = [...lines].sort((a, b) => (a.sku < b.sku ? -1 : 1));
  await client.query('SELECT 1 FROM stock WHERE sku = ANY($1) ORDER BY sku FOR UPDATE', [ordered.map((l) => l.sku)]);
  for (const { sku, qty } of ordered) {
    await client.query('UPDATE stock SET on_hand = on_hand + $2, reserved = reserved + $3 WHERE sku = $1', [
      sku,
      onHand * qty,
      reserved * qty,
    ]);
  }
}

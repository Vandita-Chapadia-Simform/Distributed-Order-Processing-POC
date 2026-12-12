import type { CommitStock } from '@dop/contracts';
import type { PoolClient } from '@dop/db';
import { enqueue } from '@dop/outbox';
import { replyRow } from './replies';

interface Reservation {
  order_id: string;
  status: string;
  lines: { sku: string; qty: number }[];
}

/**
 * Commit a reservation in the caller's transaction: the reserved stock leaves on-hand for good.
 * Idempotent: a reservation that is already committed is answered again and changes nothing.
 * Only a reserved reservation can be committed; any other state is a failure for an operator.
 * A reservation that does not exist for the order is a failure, so the command is retried and
 * then dead-lettered for an operator.
 */
export async function commitStock(client: PoolClient, command: CommitStock): Promise<void> {
  const { reservationId } = command.payload;
  const found = await client.query<Reservation>(
    'SELECT order_id, status, lines FROM reservations WHERE reservation_id = $1 FOR UPDATE',
    [reservationId],
  );
  const reservation = found.rows[0];
  if (!reservation || reservation.order_id !== command.orderId) {
    throw new Error(`No reservation ${reservationId} for order ${command.orderId}`);
  }

  if (reservation.status !== 'committed' && reservation.status !== 'reserved') {
    throw new Error(`Reservation ${reservationId} is ${reservation.status}, so it cannot be committed`);
  }
  if (reservation.status === 'reserved') {
    const lines = [...reservation.lines].sort((a, b) => (a.sku < b.sku ? -1 : 1));
    // Lock stock rows in SKU order, as reserving does, so concurrent commits and reserves cannot deadlock.
    await client.query('SELECT 1 FROM stock WHERE sku = ANY($1) ORDER BY sku FOR UPDATE', [lines.map((l) => l.sku)]);
    for (const { sku, qty } of lines) {
      await client.query('UPDATE stock SET on_hand = on_hand - $2, reserved = reserved - $2 WHERE sku = $1', [sku, qty]);
    }
    await client.query("UPDATE reservations SET status = 'committed' WHERE reservation_id = $1", [reservationId]);
  }

  await enqueue(client, [replyRow(command, { type: 'StockCommitted', payload: { reservationId } })]);
}

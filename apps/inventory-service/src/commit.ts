import type { CommitStock } from '@dop/contracts';
import type { PoolClient } from '@dop/db';
import { enqueue } from '@dop/outbox';
import { replyRow } from './replies';
import { lockReservation, moveStock } from './reservations';

/**
 * Commit a reservation in the caller's transaction: the reserved stock leaves on-hand for good.
 * Idempotent: a reservation that is already committed is answered again and changes nothing.
 * Only a reserved reservation can be committed; any other state is a failure for an operator.
 */
export async function commitStock(client: PoolClient, command: CommitStock): Promise<void> {
  const { reservationId } = command.payload;
  const reservation = await lockReservation(client, reservationId, command.orderId);

  if (reservation.status === 'reserved') {
    await moveStock(client, reservation.lines, { onHand: -1, reserved: -1 });
    await client.query("UPDATE reservations SET status = 'committed' WHERE reservation_id = $1", [reservationId]);
  } else if (reservation.status !== 'committed') {
    throw new Error(`Reservation ${reservationId} is ${reservation.status}, so it cannot be committed`);
  }

  await enqueue(client, [replyRow(command, { type: 'StockCommitted', payload: { reservationId } })]);
}

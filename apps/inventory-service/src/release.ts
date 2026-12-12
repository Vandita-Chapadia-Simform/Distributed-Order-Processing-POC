import type { ReleaseStock } from '@dop/contracts';
import type { PoolClient } from '@dop/db';
import { enqueue } from '@dop/outbox';
import { replyRow } from './replies';
import { lockReservation, moveStock } from './reservations';

/**
 * Release a reservation in the caller's transaction: the reserved stock is available again.
 * Idempotent: a reservation that is already released is answered again and changes nothing.
 * Only a reserved reservation can be released here. Returning committed stock to on-hand is part of
 * order cancellation, so a committed reservation is a failure for an operator until then.
 */
export async function releaseStock(client: PoolClient, command: ReleaseStock): Promise<void> {
  const { reservationId } = command.payload;
  const reservation = await lockReservation(client, reservationId, command.orderId);

  if (reservation.status === 'reserved') {
    await moveStock(client, reservation.lines, { onHand: 0, reserved: -1 });
    await client.query("UPDATE reservations SET status = 'released' WHERE reservation_id = $1", [reservationId]);
  } else if (reservation.status !== 'released') {
    throw new Error(`Reservation ${reservationId} is ${reservation.status}, so it cannot be released`);
  }

  await enqueue(client, [replyRow(command, { type: 'StockReleased', payload: { reservationId } })]);
}

import type { ReleaseStock } from '@dop/contracts';
import type { PoolClient } from '@dop/db';
import { enqueue } from '@dop/outbox';
import { replyRow } from './replies';
import { lockReservation, moveStock, type StockMove } from './reservations';

/**
 * Release a reservation in the caller's transaction: the reserved stock is available again.
 * A committed reservation is released too (a cancelled order gives its stock back): the quantity returns to on-hand.
 * Idempotent: a reservation that is already released is answered again and changes nothing.
 */
export async function releaseStock(client: PoolClient, command: ReleaseStock): Promise<void> {
  const { reservationId } = command.payload;
  const reservation = await lockReservation(client, reservationId, command.orderId);

  if (reservation.status !== 'released') {
    // Reserved stock leaves `reserved`; committed stock already left both, so it returns to on-hand.
    const move: StockMove = reservation.status === 'reserved' ? { onHand: 0, reserved: -1 } : { onHand: 1, reserved: 0 };
    await moveStock(client, reservation.lines, move);
    await client.query("UPDATE reservations SET status = 'released' WHERE reservation_id = $1", [reservationId]);
  }

  await enqueue(client, [replyRow(command, { type: 'StockReleased', payload: { reservationId } })]);
}

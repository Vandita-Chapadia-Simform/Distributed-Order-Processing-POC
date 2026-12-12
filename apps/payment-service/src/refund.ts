import { randomUUID } from 'node:crypto';
import type { RefundPayment } from '@dop/contracts';
import type { PoolClient } from '@dop/db';
import { enqueue } from '@dop/outbox';
import type { PaymentProvider } from './provider';
import { replyRow } from './replies';

/**
 * Give a charge back, in the caller's transaction, and queue the reply. One refund per order:
 * a resent command is answered again and the provider is not called twice. Only a succeeded charge
 * of this order can be refunded; anything else is a failure for an operator, so the command is
 * retried and then dead-lettered.
 */
export async function refundPayment(client: PoolClient, command: RefundPayment, provider: PaymentProvider): Promise<void> {
  const { paymentId, amount } = command.payload;
  const charge = await client.query<{ status: string; simulate: string }>(
    "SELECT status, simulate FROM payments WHERE order_id = $1 AND kind = 'charge' AND payment_id = $2",
    [command.orderId, paymentId],
  );
  if (charge.rows[0]?.status !== 'succeeded') {
    throw new Error(`No succeeded charge ${paymentId} for order ${command.orderId} to refund`);
  }

  const refunded = await client.query("SELECT 1 FROM payments WHERE order_id = $1 AND kind = 'refund'", [command.orderId]);
  if (refunded.rows.length === 0) {
    await provider.refund({ orderId: command.orderId, paymentId, amount });
    await client.query(
      "INSERT INTO payments (payment_id, order_id, kind, status, amount, simulate) VALUES ($1, $2, 'refund', 'succeeded', $3, $4)",
      [randomUUID(), command.orderId, amount, charge.rows[0].simulate],
    );
  }
  await enqueue(client, [replyRow(command, { type: 'PaymentRefunded', payload: { paymentId } })]);
}

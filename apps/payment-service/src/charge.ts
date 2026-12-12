import { randomUUID } from 'node:crypto';
import type { ChargePayment } from '@dop/contracts';
import type { PoolClient } from '@dop/db';
import { enqueue } from '@dop/outbox';
import type { PaymentProvider } from './provider';
import { replyRow } from './replies';

/** A charge as recorded. `pending` is a charge the provider has not answered yet. */
export interface ChargeRow {
  payment_id: string;
  status: 'succeeded' | 'declined' | 'pending';
  amount: number;
  reason: string | null;
}

/** The reply a settled charge is answered with; null while it is still pending. */
export function chargeReply(command: Parameters<typeof replyRow>[0], payment: ChargeRow) {
  switch (payment.status) {
    case 'succeeded':
      return replyRow(command, { type: 'PaymentSucceeded', payload: { paymentId: payment.payment_id, amount: payment.amount } });
    case 'declined':
      return replyRow(command, { type: 'PaymentDeclined', payload: { reason: payment.reason ?? 'declined' } });
    case 'pending':
      return null;
  }
}

/**
 * Charge an order through the provider, in the caller's transaction, and queue the reply.
 * One charge per order: a resent command is answered from the recorded charge and the provider is
 * not called again. A provider that cannot answer throws, so the whole command is retried.
 * A charge the provider leaves pending (`timeout`, `hang`) is recorded with when it will answer and
 * replies nothing now; `settleDuePayments` sends the reply when that time comes.
 *
 * The provider is called inside the transaction. Commands are handled one at a time per consumer,
 * so two charges for one order do not overlap today; if they ever did, the unique (order_id, kind)
 * key makes the loser fail and be answered from the winner's row. A real provider would also need
 * an idempotency key on the charge request.
 */
export async function chargePayment(
  client: PoolClient,
  command: ChargePayment,
  provider: PaymentProvider,
  attempt: number,
): Promise<void> {
  const existing = await client.query<ChargeRow>(
    "SELECT payment_id, status, amount, reason FROM payments WHERE order_id = $1 AND kind = 'charge'",
    [command.orderId],
  );
  if (existing.rows[0]) {
    const reply = chargeReply(command, existing.rows[0]);
    if (reply) await enqueue(client, [reply]);
    return;
  }

  const { amount, simulate } = command.payload;
  const outcome = await provider.charge({ orderId: command.orderId, amount, simulate, attempt });
  const paymentId = randomUUID();
  const replyAfterMs = outcome.status === 'pending' ? outcome.replyAfterMs : null;
  const reason = outcome.status === 'declined' ? outcome.reason : null;

  await client.query(
    `INSERT INTO payments (payment_id, order_id, kind, status, amount, simulate, reason, reply_at, command_id, correlation_id)
     VALUES ($1, $2, 'charge', $3, $4, $5, $6, CASE WHEN $7::int IS NULL THEN NULL ELSE now() + $7::int * interval '1 millisecond' END, $8, $9)`,
    [paymentId, command.orderId, outcome.status, amount, simulate, reason, replyAfterMs, command.messageId, command.correlationId],
  );
  const reply = chargeReply(command, { payment_id: paymentId, status: outcome.status, amount, reason });
  if (reply) await enqueue(client, [reply]);
}

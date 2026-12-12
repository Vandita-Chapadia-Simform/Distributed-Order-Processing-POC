import { randomUUID } from 'node:crypto';
import type { ChargePayment } from '@dop/contracts';
import type { PoolClient } from '@dop/db';
import { enqueue } from '@dop/outbox';
import type { ChargeOutcome, PaymentProvider } from './provider';
import { replyRow } from './replies';

interface Payment {
  payment_id: string;
  status: ChargeOutcome['status'];
  amount: number;
  reason: string | null;
}

const answer = (command: ChargePayment, payment: Payment) =>
  payment.status === 'succeeded'
    ? replyRow(command, { type: 'PaymentSucceeded', payload: { paymentId: payment.payment_id, amount: payment.amount } })
    : replyRow(command, { type: 'PaymentDeclined', payload: { reason: payment.reason ?? 'declined' } });

/**
 * Charge an order through the provider, in the caller's transaction, and queue the reply.
 * One charge per order: a resent command is answered from the recorded charge and the provider is
 * not called again. A provider that cannot answer throws, so the whole command is retried.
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
  const existing = await client.query<Payment>(
    "SELECT payment_id, status, amount, reason FROM payments WHERE order_id = $1 AND kind = 'charge'",
    [command.orderId],
  );
  if (existing.rows[0]) {
    await enqueue(client, [answer(command, existing.rows[0])]);
    return;
  }

  const { amount, simulate } = command.payload;
  const outcome = await provider.charge({ orderId: command.orderId, amount, simulate, attempt });
  const payment: Payment = {
    payment_id: randomUUID(),
    status: outcome.status,
    amount,
    reason: outcome.status === 'declined' ? outcome.reason : null,
  };
  await client.query(
    "INSERT INTO payments (payment_id, order_id, kind, status, amount, simulate, reason) VALUES ($1, $2, 'charge', $3, $4, $5, $6)",
    [payment.payment_id, command.orderId, payment.status, amount, simulate, payment.reason],
  );
  await enqueue(client, [answer(command, payment)]);
}

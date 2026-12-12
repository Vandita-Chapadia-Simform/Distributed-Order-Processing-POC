import { withTransaction, type Pool } from '@dop/db';
import { enqueue } from '@dop/outbox';
import { chargeReply } from './charge';

interface DueCharge {
  payment_id: string;
  order_id: string;
  amount: number;
  command_id: string;
  correlation_id: string;
}

/**
 * Answer the charges whose provider reply time has come: each becomes a succeeded charge and its
 * PaymentSucceeded reply is queued, in one transaction. This is how a `timeout` charge succeeds long
 * after its command was handled, so the order has to treat it as a Late payment. Returns how many were settled.
 */
export async function settleDuePayments(pool: Pool, batchSize = 20): Promise<number> {
  return withTransaction(pool, async (client) => {
    const due = await client.query<DueCharge>(
      `SELECT payment_id, order_id, amount, command_id, correlation_id FROM payments
       WHERE kind = 'charge' AND status = 'pending' AND reply_at <= now()
       ORDER BY reply_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    for (const charge of due.rows) {
      await client.query("UPDATE payments SET status = 'succeeded', reply_at = NULL WHERE payment_id = $1", [charge.payment_id]);
      const reply = chargeReply(
        { messageId: charge.command_id, orderId: charge.order_id, correlationId: charge.correlation_id },
        { payment_id: charge.payment_id, status: 'succeeded', amount: charge.amount, reason: null },
      );
      if (reply) await enqueue(client, [reply]);
    }
    return due.rows.length;
  });
}

export interface Settler {
  stop(): Promise<void>;
}

/** Poll for due charges until stopped. One settler per service. */
export function startSettler({ pool, pollMs = 200, onError = () => undefined }: { pool: Pool; pollMs?: number; onError?: (err: unknown) => void }): Settler {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      running = settleDuePayments(pool).catch(onError).finally(schedule);
    }, pollMs);
  };
  schedule();

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}

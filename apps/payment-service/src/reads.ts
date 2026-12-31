import type { PaymentRecord, PaymentsQuery } from '@dop/contracts';
import type { Pool } from '@dop/db';

interface PaymentRow {
  payment_id: string;
  order_id: string;
  kind: PaymentRecord['kind'];
  status: PaymentRecord['status'];
  amount: number;
  simulate: PaymentRecord['simulate'];
  reason: string | null;
  created_at: Date;
}

const COLUMNS = 'payment_id, order_id, kind, status, amount, simulate, reason, created_at';

const toRecord = (r: PaymentRow): PaymentRecord => ({
  paymentId: r.payment_id,
  orderId: r.order_id,
  kind: r.kind,
  status: r.status,
  amountCents: r.amount,
  simulate: r.simulate,
  reason: r.reason,
  createdAt: r.created_at.toISOString(),
});

/** The charge of an Order, then its Refund if it had one; empty if it was never charged. */
export async function readOrderPayments(pool: Pool, orderId: string): Promise<PaymentRecord[]> {
  const { rows } = await pool.query<PaymentRow>(`SELECT ${COLUMNS} FROM payments WHERE order_id = $1 ORDER BY created_at, kind`, [orderId]);
  return rows.map(toRecord);
}

/** The latest charges and refunds, newest first. */
export async function readPayments(pool: Pool, { status, limit }: PaymentsQuery): Promise<PaymentRecord[]> {
  const { rows } = await pool.query<PaymentRow>(
    `SELECT ${COLUMNS} FROM payments WHERE $1::text IS NULL OR status = $1 ORDER BY created_at DESC, payment_id LIMIT $2`,
    [status ?? null, limit],
  );
  return rows.map(toRecord);
}

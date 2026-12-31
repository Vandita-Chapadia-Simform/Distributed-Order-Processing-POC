import type { EmailRecord, EmailsQuery } from '@dop/contracts';
import type { Pool } from '@dop/db';

interface EmailRow {
  event_id: string;
  order_id: string;
  template: EmailRecord['template'];
  recipient: string | null;
  status: EmailRecord['status'];
  attempts: number;
  last_error: string | null;
  created_at: Date;
  sent_at: Date | null;
}

const COLUMNS = 'event_id, order_id, template, recipient, status, attempts, last_error, created_at, sent_at';

const toRecord = (r: EmailRow): EmailRecord => ({
  eventId: r.event_id,
  orderId: r.order_id,
  template: r.template,
  recipient: r.recipient,
  status: r.status,
  attempts: r.attempts,
  lastError: r.last_error,
  createdAt: r.created_at.toISOString(),
  sentAt: r.sent_at?.toISOString() ?? null,
});

/** The emails of an Order, oldest first: empty if it has had none yet, null if this service never saw the Order. */
export async function readOrderEmails(pool: Pool, orderId: string): Promise<EmailRecord[] | null> {
  const { rows } = await pool.query<EmailRow>(`SELECT ${COLUMNS} FROM email_log WHERE order_id = $1 ORDER BY created_at, event_id`, [orderId]);
  if (rows.length > 0) return rows.map(toRecord);
  const seen = await pool.query('SELECT 1 FROM order_contacts WHERE order_id = $1', [orderId]);
  return seen.rows.length > 0 ? [] : null;
}

/** The latest emails, newest first. */
export async function readEmails(pool: Pool, { status, limit }: EmailsQuery): Promise<EmailRecord[]> {
  const { rows } = await pool.query<EmailRow>(
    `SELECT ${COLUMNS} FROM email_log WHERE $1::text IS NULL OR status = $1 ORDER BY created_at DESC, event_id LIMIT $2`,
    [status ?? null, limit],
  );
  return rows.map(toRecord);
}

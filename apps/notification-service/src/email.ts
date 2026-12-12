import { SEND_EMAIL_QUEUE, sendEmailJobSchema, type SendEmailJob } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { Queue, UnrecoverableError, Worker, type ConnectionOptions } from 'bullmq';
import nodemailer from 'nodemailer';
import { renderEmail } from './templates';

/** A send-email job is tried this many times in all, then stays in the failed set. */
export const EMAIL_ATTEMPTS = 5;

/** How far a retry delay may stray from the exponential schedule, as a share of it. */
export const BACKOFF_JITTER = 0.5;

export interface EmailQueueOptions {
  connection: ConnectionOptions;
  /** Redis key prefix, to keep a test's jobs apart from everyone else's. */
  prefix?: string;
}

/** The queue mail is sent from: 5 attempts, exponential backoff from `backoffMs` with jitter. */
export function createEmailQueue({ connection, prefix, backoffMs = 1000 }: EmailQueueOptions & { backoffMs?: number }): Queue<SendEmailJob> {
  return new Queue<SendEmailJob>(SEND_EMAIL_QUEUE, {
    connection,
    ...(prefix ? { prefix } : {}),
    defaultJobOptions: { attempts: EMAIL_ATTEMPTS, backoff: { type: 'exponential', delay: backoffMs, jitter: BACKOFF_JITTER } },
  });
}

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** Hands one mail to the provider; rejects if the provider did not take it. */
export type SendMail = (mail: Mail) => Promise<{ messageId: string }>;

export interface MailerOptions {
  host: string;
  port: number;
  from?: string;
}

/** SMTP, to Mailpit. Short timeouts, so a provider that is down fails an attempt quickly. */
export function createMailer({ host, port, from = 'orders@dop.example.test' }: MailerOptions): SendMail {
  const transport = nodemailer.createTransport({ host, port, secure: false, ignoreTLS: true, connectionTimeout: 3000, greetingTimeout: 3000, socketTimeout: 5000 });
  return async (mail) => {
    const info = await transport.sendMail({ from, ...mail });
    return { messageId: info.messageId };
  };
}

/** Why a send failed, in words: Node reports a refused connection to `localhost` as an AggregateError with no message. */
export function describeSendError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const parts = [err.message, ...(err instanceof AggregateError ? err.errors.map((e: unknown) => (e instanceof Error ? e.message || (e as { code?: string }).code : String(e))) : [])];
  const code = (err as { code?: string }).code;
  return [code, ...parts].filter(Boolean).join(': ') || err.name;
}

/** Record a failed attempt. A mail that already went out stays sent: this write can arrive after a later success. */
export async function markAttemptFailed(pool: Pool, eventId: string, { final, attempts, error }: { final: boolean; attempts: number; error: string }): Promise<void> {
  await pool.query("UPDATE email_log SET status = $2, attempts = $3, last_error = $4 WHERE event_id = $1 AND status <> 'sent'", [
    eventId,
    final ? 'failed' : 'retrying',
    attempts,
    error,
  ]);
}

export interface EmailWorkerOptions extends EmailQueueOptions {
  pool: Pool;
  send: SendMail;
  onError?: (err: unknown) => void;
}

/**
 * Sends the mail for each job and records the outcome in email_log. A job whose mail already went out
 * is not sent again, so re-running a completed job cannot double the mail. A failed attempt throws, and
 * BullMQ retries it; after the last attempt the job stays in the failed set.
 */
export function startEmailWorker({ connection, prefix, pool, send, onError = () => undefined }: EmailWorkerOptions): Worker<SendEmailJob> {
  const worker = new Worker<SendEmailJob>(
    SEND_EMAIL_QUEUE,
    async (job) => {
      const parsed = sendEmailJobSchema.safeParse(job.data);
      // A job nobody can read is not retried: waiting will not mend it, so it goes straight to the failed set.
      if (!parsed.success) throw new UnrecoverableError(`invalid send-email job: ${parsed.error.message}`);
      const data = parsed.data;
      const eventId = job.id as string;
      const { rows } = await pool.query('SELECT status FROM email_log WHERE event_id = $1', [eventId]);
      if (rows[0]?.status === 'sent') return;

      const { messageId } = await send({ to: data.to, ...renderEmail(data) }).catch((err: unknown) => {
        throw new Error(`Sending to ${data.to} failed: ${describeSendError(err)}`, { cause: err });
      });
      // An upsert: the worker can finish before the handler that added the job has committed its log row.
      await pool.query(
        `INSERT INTO email_log (event_id, order_id, template, recipient, status, attempts, smtp_message_id, sent_at)
         VALUES ($1, $2, $3, $4, 'sent', $5, $6, now())
         ON CONFLICT (event_id) DO UPDATE
           SET status = 'sent', attempts = $5, last_error = NULL, smtp_message_id = $6, sent_at = now()`,
        [eventId, data.orderId, data.template, data.to, job.attemptsMade + 1, messageId],
      );
    },
    { connection, ...(prefix ? { prefix } : {}) },
  );

  worker.on('failed', (job, err) => {
    if (!job?.id) return;
    const final = job.attemptsMade >= (job.opts.attempts ?? EMAIL_ATTEMPTS);
    markAttemptFailed(pool, job.id, { final, attempts: job.attemptsMade, error: err.message }).catch(onError);
  });
  worker.on('error', onError);
  return worker;
}

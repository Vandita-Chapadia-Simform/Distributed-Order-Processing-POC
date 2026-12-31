import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { SEND_EMAIL_QUEUE, type SendEmailJob } from '@dop/contracts';
import { publishEvent } from '@dop/streams';
import { createTestDb, createTestRedis, testMailpit, testUrls, waitFor, type TestDb, type TestRedis } from '@dop/testing';
import type { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createEmailQueue, createMailer, EMAIL_ATTEMPTS, markAttemptFailed, startEmailWorker, type SendMail } from './email';
import { orderEvent, orderPlaced } from './fixtures';
import { notificationMigrations } from './migrations';
import { handleEvent, startNotifier, type RunningNotifier } from './notifier';
import { recipientFor } from './templates';

let db: TestDb;
let rd: TestRedis;
let bull: Redis;
let queue: Queue<SendEmailJob>;
let notifier: RunningNotifier;
let worker: Worker<SendEmailJob>;
const bullPrefix = `bull.${randomUUID().slice(0, 8)}`;

// The address mail goes to is switched under the worker, which is what stopping and starting Mailpit does to it.
const mailpit = createMailer({ host: testMailpit.smtpHost, port: testMailpit.smtpPort });
let smtpUp = true;
let closedPort = 0;
let sends = 0;
const send: SendMail = async (mail) => {
  sends++;
  return smtpUp ? mailpit(mail) : createMailer({ host: testMailpit.smtpHost, port: closedPort })(mail);
};

beforeAll(async () => {
  db = await createTestDb(testUrls.notifications, notificationMigrations());
  rd = createTestRedis();
  bull = new Redis(testUrls.redis, { maxRetriesPerRequest: null });
  queue = createEmailQueue({ connection: bull, prefix: bullPrefix, backoffMs: 20 });
  worker = startEmailWorker({ connection: bull, prefix: bullPrefix, pool: db.pool, send });
  notifier = await startNotifier({ pool: db.pool, redis: rd.connect(), queue, stream: rd.stream, group: 'notifications', consumer: 't1', blockMs: 100, retryDelayMs: 50 });

  // a port nothing listens on
  closedPort = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
});
afterAll(async () => {
  await notifier.stop();
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  bull.disconnect();
  await rd.drop();
  await db.drop();
});

interface Mail {
  ID: string;
  Subject: string;
  To: { Address: string }[];
}
/** What Mailpit holds for one address. */
async function mailTo(address: string): Promise<Mail[]> {
  const res = await fetch(`${testMailpit.api}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`);
  return ((await res.json()) as { messages: Mail[] }).messages;
}
const logOf = async (eventId: string) => (await db.pool.query('SELECT * FROM email_log WHERE event_id = $1', [eventId])).rows[0];

/** Place an order for a fresh customer on the Stream and return what the tests need to follow it. */
async function placeOrder() {
  const orderId = randomUUID();
  const customerId = `cust-${randomUUID().slice(0, 8)}`;
  await publishEvent(rd.redis, rd.stream, orderPlaced(orderId, customerId));
  return { orderId, customerId, to: recipientFor(customerId) };
}

const ENDINGS = [
  { type: 'OrderConfirmed', payload: { total: 5998 }, subject: 'confirmed', body: '$59.98' },
  { type: 'OrderRejected', payload: { reason: 'out_of_stock', missingLines: [{ sku: 'SKU-RARE', requested: 5, available: 3 }] }, subject: 'could not be placed', body: 'SKU-RARE' },
  { type: 'PaymentFailed', payload: { reason: 'card_declined' }, subject: 'failed', body: 'card_declined' },
  { type: 'OrderExpired', payload: { reason: 'payment_timeout' }, subject: 'expired', body: 'payment_timeout' },
  { type: 'OrderCancelled', payload: { reason: 'customer_request' }, subject: 'cancelled', body: 'customer_request' },
];

describe('emails for order events', () => {
  it.each(ENDINGS)('$type sends one email to the customer, from the matching template', async ({ type, payload, subject }) => {
    const { orderId, to } = await placeOrder();
    const event = orderEvent(type, orderId, 2, payload);
    await publishEvent(rd.redis, rd.stream, event);

    const mails = await waitFor(async () => {
      const found = await mailTo(to);
      return found.length > 0 ? found : false;
    });
    expect(mails).toHaveLength(1);
    expect(mails[0]!.To[0]!.Address).toBe(to);
    expect(mails[0]!.Subject).toContain(subject);
    await waitFor(async () => (await logOf(event.eventId))?.status === 'sent');
    expect(await logOf(event.eventId)).toMatchObject({ template: expect.any(String), recipient: to, order_id: orderId });
  });

  it.each([
    { end: 'OrderExpired', before: [], reason: 'reservation_timeout', says: 'could not reserve your items in time' },
    { end: 'OrderCancelled', before: ['CancellationRequested'], reason: 'changed my mind', says: 'is cancelled (changed my mind)' },
  ])('sends one email in all for an order whose stock was reserved too late: $end', async ({ end, before, reason, says }) => {
    const { orderId, to } = await placeOrder();
    const reservationId = randomUUID();
    const history: [string, unknown][] = [
      ...before.map((type): [string, unknown] => [type, { reason, fromState: 'Placed' }]),
      ['ReservationTimedOut', { deadlineAt: '2026-12-13T10:01:00.000Z' }],
      [end, { reason }],
      ['LateReservationIgnored', { reservationId }],
      ['StockReleased', { reservationId }],
    ];
    for (const [i, [type, payload]] of history.entries()) await publishEvent(rd.redis, rd.stream, orderEvent(type, orderId, i + 2, payload));
    // another order's email proves the consumer got past them all
    const other = await placeOrder();
    await publishEvent(rd.redis, rd.stream, orderEvent('OrderConfirmed', other.orderId, 2, { total: 1 }));
    await waitFor(async () => (await mailTo(other.to)).length === 1);
    const [mail, ...more] = await waitFor(async () => { const found = await mailTo(to); return found.length > 0 && found; });
    expect(more).toEqual([]);
    const body = (await (await fetch(`${testMailpit.api}/api/v1/message/${mail!.ID}`)).json()) as { Text: string };
    expect(body.Text).toContain(says);
  });

  it('puts the order facts in the body', async () => {
    const { orderId, to } = await placeOrder();
    await publishEvent(rd.redis, rd.stream, orderEvent('OrderConfirmed', orderId, 2, { total: 5998 }));
    const [mail] = await waitFor(async () => {
      const found = await mailTo(to);
      return found.length > 0 ? found : false;
    });
    const body = (await (await fetch(`${testMailpit.api}/api/v1/message/${mail!.ID}`)).json()) as { Text: string };
    expect(mail!.Subject).toContain(orderId.slice(0, 8));
    expect(body.Text).toContain('$59.98');
  });

  it.each(['StockReserved', 'PaymentSucceeded', 'StockCommitted', 'PaymentRefunded', 'LatePaymentIgnored', 'ReservationTimedOut', 'LateReservationIgnored', 'StockReleased', 'CancellationRequested'])(
    'sends nothing for %s',
    async (type) => {
      const { orderId } = await placeOrder();
      const event = orderEvent(type, orderId, 2, {});
      await publishEvent(rd.redis, rd.stream, event);
      // a later email event proves the consumer got past it
      const marker = orderEvent('OrderConfirmed', orderId, 3, { total: 1 });
      await publishEvent(rd.redis, rd.stream, marker);
      await waitFor(async () => (await logOf(marker.eventId))?.status === 'sent');
      expect(await logOf(event.eventId)).toBeUndefined();
      expect(await queue.getJob(event.eventId)).toBeUndefined();
    },
  );
});

describe('redelivery', () => {
  it('sends at most one email when the same event is on the Stream twice', async () => {
    const { orderId, to } = await placeOrder();
    const event = orderEvent('OrderConfirmed', orderId, 2, { total: 5998 });
    await publishEvent(rd.redis, rd.stream, event);
    await publishEvent(rd.redis, rd.stream, event);
    await publishEvent(rd.redis, rd.stream, orderEvent('OrderCancelled', orderId, 3, { reason: 'customer_request' })); // proves both copies were read

    await waitFor(async () => (await mailTo(to)).length >= 2);
    await new Promise((r) => setTimeout(r, 300));
    const subjects = (await mailTo(to)).map((m) => m.Subject);
    expect(subjects.filter((s) => s.includes('confirmed'))).toHaveLength(1);
  });

  it('adds one job per event id even if the handler runs again after a crash', async () => {
    const { orderId, customerId } = await placeOrder();
    await waitFor(async () => (await db.pool.query('SELECT 1 FROM order_contacts WHERE order_id = $1', [orderId])).rowCount === 1);
    const event = orderEvent('OrderExpired', orderId, 2, { reason: 'payment_timeout' });
    // a queue nobody works, so the job stays where we can count it
    const idle = createEmailQueue({ connection: bull, prefix: `${bullPrefix}.idle`, backoffMs: 20 });
    await handleEvent(db.pool, idle, event);
    await handleEvent(db.pool, idle, event); // the entry was not acknowledged, so it comes back
    expect(await idle.getJobCounts('waiting', 'delayed', 'active')).toMatchObject({ waiting: 1 });
    expect((await idle.getJob(event.eventId))?.data).toMatchObject({ to: recipientFor(customerId), template: 'order-expired', orderId });
    await idle.obliterate({ force: true });
    await idle.close();
  });

  it('rolls the inbox back when the job cannot be added, so the retry still sends it', async () => {
    const { orderId } = await placeOrder();
    await waitFor(async () => (await db.pool.query('SELECT 1 FROM order_contacts WHERE order_id = $1', [orderId])).rowCount === 1);
    const event = orderEvent('OrderExpired', orderId, 2, { reason: 'payment_timeout' });
    const broken = { add: () => Promise.reject(new Error('redis down')) } as unknown as Queue<SendEmailJob>;
    await expect(handleEvent(db.pool, broken, event)).rejects.toThrow('redis down');
    expect(await logOf(event.eventId)).toBeUndefined();

    const idle = createEmailQueue({ connection: bull, prefix: `${bullPrefix}.idle2`, backoffMs: 20 });
    await handleEvent(db.pool, idle, event);
    expect(await idle.getJob(event.eventId)).toBeDefined();
    await idle.obliterate({ force: true });
    await idle.close();
  });

  it('does not send again when a job runs after its email already went out', async () => {
    const { orderId, to } = await placeOrder();
    const event = orderEvent('OrderConfirmed', orderId, 2, { total: 5998 });
    await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await logOf(event.eventId))?.status === 'sent');

    const before = sends;
    await (await queue.getJob(event.eventId))!.retry('completed');
    await waitFor(async () => (await queue.getJobCounts('waiting', 'active', 'delayed')).waiting === 0 && sends >= before);
    await new Promise((r) => setTimeout(r, 300));
    expect(sends).toBe(before);
    expect((await mailTo(to)).filter((m) => m.Subject.includes('confirmed'))).toHaveLength(1);
  });
});

describe('the worker and the log', () => {
  it('records the send even when the worker finishes before the log row is committed, and the late log row does not undo it', async () => {
    const { orderId, to } = await placeOrder();
    await waitFor(async () => (await db.pool.query('SELECT 1 FROM order_contacts WHERE order_id = $1', [orderId])).rowCount === 1);
    const event = orderEvent('OrderConfirmed', orderId, 2, { total: 5998 });
    // the job is added and worked before handleEvent has committed anything
    await queue.add(SEND_EMAIL_QUEUE, { to, template: 'order-confirmed', orderId, params: { totalCents: 5998 } }, { jobId: event.eventId });
    await waitFor(async () => (await logOf(event.eventId))?.status === 'sent');

    await handleEvent(db.pool, queue, event); // the stream entry arrives afterwards: its log row finds the existing one
    expect(await logOf(event.eventId)).toMatchObject({ status: 'sent', recipient: to, order_id: orderId });
    expect((await mailTo(to)).filter((m) => m.Subject.includes('confirmed'))).toHaveLength(1);
  });

  it('keeps a sent mail sent when a failure from an earlier attempt is written late', async () => {
    const { orderId, to } = await placeOrder();
    const event = orderEvent('OrderConfirmed', orderId, 2, { total: 5998 });
    await publishEvent(rd.redis, rd.stream, event);
    await waitFor(async () => (await logOf(event.eventId))?.status === 'sent');
    // a late 'failed' listener write is just this statement
    await markAttemptFailed(db.pool, event.eventId, { final: true, attempts: 5, error: 'late' });
    expect(await logOf(event.eventId)).toMatchObject({ status: 'sent', last_error: null });
    expect(to).toBeTruthy();
  });
});

describe('an order without a known customer', () => {
  it('is logged as skipped and does not block the mail behind it', async () => {
    const unknown = orderEvent('OrderConfirmed', randomUUID(), 2, { total: 5998 }); // no OrderPlaced was ever seen
    await publishEvent(rd.redis, rd.stream, unknown);
    const { orderId, to } = await placeOrder();
    await publishEvent(rd.redis, rd.stream, orderEvent('OrderConfirmed', orderId, 2, { total: 5998 }));

    await waitFor(async () => (await mailTo(to)).length === 1);
    expect(await logOf(unknown.eventId)).toMatchObject({ status: 'skipped', recipient: null });
    expect(await queue.getJob(unknown.eventId)).toBeUndefined();
  });
});

describe('the email provider is down', () => {
  it('retries 5 times with backoff, then leaves the job in the failed set; restarting it and retrying the job delivers the mail', async () => {
    smtpUp = false;
    const { orderId, to } = await placeOrder();
    const event = orderEvent('OrderConfirmed', orderId, 2, { total: 5998 });
    const before = sends;
    await publishEvent(rd.redis, rd.stream, event);

    await waitFor(async () => (await (await queue.getJob(event.eventId))?.isFailed()) === true, 15_000);
    const failed = (await queue.getJob(event.eventId))!; // read again: the job as it is now it has failed
    expect(failed.attemptsMade).toBe(EMAIL_ATTEMPTS);
    expect(sends - before).toBe(EMAIL_ATTEMPTS);
    expect(failed.opts.backoff).toMatchObject({ type: 'exponential', jitter: expect.any(Number) });
    expect(failed.failedReason).toMatch(/Sending to .* failed: .*ECONNREFUSED/);
    expect(await mailTo(to)).toHaveLength(0);
    await waitFor(async () => (await logOf(event.eventId))?.status === 'failed');
    expect((await logOf(event.eventId)).last_error).toMatch(/ECONNREFUSED/);
    expect(await (await queue.getFailed()).map((j) => j.id)).toContain(event.eventId);

    smtpUp = true; // Mailpit is back
    await failed.retry('failed', { resetAttemptsMade: true }); // a fresh run of 5 attempts, with backoff
    await waitFor(async () => (await mailTo(to)).length === 1, 10_000);
    await waitFor(async () => (await logOf(event.eventId))?.status === 'sent');
    expect(await queue.getJob(event.eventId).then((j) => j?.isCompleted())).toBe(true);
  });

  it('keeps consuming the Stream while mail is failing', async () => {
    smtpUp = false;
    const a = await placeOrder();
    const b = await placeOrder();
    await publishEvent(rd.redis, rd.stream, orderEvent('OrderConfirmed', a.orderId, 2, { total: 1 }));
    const second = orderEvent('OrderCancelled', b.orderId, 2, { reason: 'customer_request' });
    await publishEvent(rd.redis, rd.stream, second);
    // the consumer took both entries and queued a job for each, whether or not mail can leave
    await waitFor(async () => (await logOf(second.eventId)) !== undefined);
    expect(await queue.getJob(second.eventId)).toBeDefined();
    smtpUp = true;
    await waitFor(async () => (await mailTo(b.to)).length === 1, 15_000);
    // Both jobs are retrying: wait for a's email too, so no attempt is left to count as a send in the next test.
    await waitFor(async () => (await mailTo(a.to)).length === 1, 15_000);
  });
});

describe('a send-email job that cannot be read', () => {
  it('is not retried: it goes to the failed set after one attempt, and nothing is sent', async () => {
    const before = sends;
    const id = randomUUID();
    await queue.add(SEND_EMAIL_QUEUE, { to: 'nobody@customers.example.test', template: 'order-shipped', orderId: 'not-a-uuid', params: {} } as unknown as SendEmailJob, { jobId: id });
    await waitFor(async () => (await (await queue.getJob(id))?.isFailed()) === true, 5000, 25);
    const job = (await queue.getJob(id))!; // read again: the job as it is now it has failed
    expect(job.attemptsMade).toBe(1);
    expect(job.failedReason).toBeTruthy();
    expect(sends).toBe(before);
  });
});

describe('the send-email queue', () => {
  it('is named as the design says', () => {
    expect(queue.name).toBe(SEND_EMAIL_QUEUE);
  });
});

import { randomUUID } from 'node:crypto';
import {
  chargePaymentSchema,
  paymentDeclinedReplySchema,
  paymentRefundedReplySchema,
  paymentRoutingKeys,
  refundPaymentSchema,
  paymentSucceededReplySchema,
  type ChargePayment,
  type RefundPayment,
  type SimulationMode,
} from '@dop/contracts';
import { connectRabbit, declareTopology, deadLetterQueueName, deleteTopology, publishMessage, retryQueueName, systemTopology, type Rabbit } from '@dop/messaging';
import { createTestDb, testPrefix, testUrls, waitFor, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { paymentMigrations } from './migrations';
import { startPayment, type RunningPayment } from './payment';
import { mockProvider, type ChargeRequest, type PaymentProvider } from './provider';

/** How long a `timeout` charge takes to answer in these tests. */
const TIMEOUT_REPLY_MS = 400;

let db: TestDb;
let rabbit: Rabbit;
let payment: RunningPayment;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });

/** What the provider was asked, so tests can see how often it was called and on which attempt. */
const calls: ChargeRequest[] = [];
const provider: PaymentProvider = {
  charge(request) {
    calls.push(request);
    return mockProvider({ timeoutReplyMs: TIMEOUT_REPLY_MS }).charge(request);
  },
  refund(request) {
    refunds.push(request);
    return mockProvider().refund(request);
  },
};
const refunds: Parameters<PaymentProvider['refund']>[0][] = [];
const callsFor = (orderId: string) => calls.filter((c) => c.orderId === orderId);

interface Reply {
  key: string;
  body: { orderId: string; payload: Record<string, unknown> };
}
const replies: Reply[] = [];
const repliesTo = (orderId: string) => replies.filter((r) => r.body.orderId === orderId);
const replyFor = (orderId: string, nth = 1): Promise<Reply> => waitFor(async () => repliesTo(orderId)[nth - 1]);

beforeAll(async () => {
  db = await createTestDb(testUrls.payments, paymentMigrations());
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  await rabbit.channel.consume(
    topo.queues.orderReplies,
    (m) => m && replies.push({ key: m.fields.routingKey, body: JSON.parse(m.content.toString()) }),
    { noAck: true },
  );
  payment = await startPayment({
    pool: db.pool,
    rabbit: await connectRabbit(testUrls.rabbit),
    topology: topo,
    provider,
    relayPollMs: 20,
    settlePollMs: 20,
  });
});
afterAll(async () => {
  await payment.stop();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await db.drop();
});

function charge(simulate: SimulationMode, over: Partial<ChargePayment> = {}, amount = 4_999): ChargePayment {
  const orderId = randomUUID();
  return chargePaymentSchema.parse({
    messageId: randomUUID(),
    schemaVersion: 1,
    type: 'ChargePayment',
    orderId,
    correlationId: orderId,
    causationId: randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: { kind: 'system', id: 'order-service' },
    payload: { amount, simulate },
    ...over,
  });
}
const send = (c: ChargePayment) => publishMessage(rabbit.channel, topo.exchanges.commands, paymentRoutingKeys.chargePayment, c);
const paymentRows = async (orderId: string) => (await db.pool.query('SELECT * FROM payments WHERE order_id = $1', [orderId])).rows;

/** Wait until everything sent so far was handled and its replies arrived (commands run one at a time, replies leave in order). */
async function settled() {
  const c = charge('success');
  await send(c);
  await replyFor(c.orderId);
}

describe('charging', () => {
  it('replies PaymentSucceeded with the amount and a payment id, and records the charge', async () => {
    const c = charge('success');
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(paymentRoutingKeys.paymentSucceeded);
    const parsed = paymentSucceededReplySchema.parse(reply.body);
    expect(parsed).toMatchObject({
      orderId: c.orderId,
      correlationId: c.correlationId,
      causationId: c.messageId,
      actor: { kind: 'system', id: 'payment-service' },
      payload: { amount: 4_999 },
    });
    expect(await paymentRows(c.orderId)).toMatchObject([
      { payment_id: parsed.payload.paymentId, kind: 'charge', status: 'succeeded', amount: 4_999, simulate: 'success' },
    ]);
  });

  it('replies PaymentDeclined with a reason when the order asked for a decline', async () => {
    const c = charge('decline');
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(paymentRoutingKeys.paymentDeclined);
    expect(paymentDeclinedReplySchema.parse(reply.body).payload).toEqual({ reason: 'card_declined' });
    expect(await paymentRows(c.orderId)).toMatchObject([{ kind: 'charge', status: 'declined' }]);
  });

  it('carries the order\'s requested mode to the provider', async () => {
    const c = charge('decline');
    await send(c);
    await replyFor(c.orderId);
    expect(callsFor(c.orderId).map((r) => [r.simulate, r.amount])).toEqual([['decline', 4_999]]);
  });
});

describe('flaky provider', () => {
  it('fails transiently twice, retried through the tiers, then succeeds with a single reply and a single charge', async () => {
    const c = charge('flaky');
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(paymentRoutingKeys.paymentSucceeded);
    await settled();
    expect(callsFor(c.orderId).map((r) => r.attempt)).toEqual([0, 1, 2]);
    expect(repliesTo(c.orderId)).toHaveLength(1);
    expect(await paymentRows(c.orderId)).toHaveLength(1);
  });
});

describe('duplicates', () => {
  it('has no second effect when the same command is delivered twice', async () => {
    const c = charge('success');
    await send(c);
    await send(c);
    await settled();
    expect(callsFor(c.orderId)).toHaveLength(1);
    expect(repliesTo(c.orderId)).toHaveLength(1);
    expect(await paymentRows(c.orderId)).toHaveLength(1);
  });

  it('answers a resent charge for an order already charged with the same payment, without calling the provider again', async () => {
    const first = charge('success');
    await send(first);
    const r1 = paymentSucceededReplySchema.parse((await replyFor(first.orderId)).body);
    await send(charge('success', { orderId: first.orderId, correlationId: first.orderId }));
    const r2 = paymentSucceededReplySchema.parse((await replyFor(first.orderId, 2)).body);
    expect(r2.payload.paymentId).toBe(r1.payload.paymentId);
    expect(callsFor(first.orderId)).toHaveLength(1);
    expect(await paymentRows(first.orderId)).toHaveLength(1);
  });

  it('answers a resent charge for a declined order with the same decline', async () => {
    const first = charge('decline');
    await send(first);
    await replyFor(first.orderId);
    await send(charge('decline', { orderId: first.orderId, correlationId: first.orderId }));
    const reply = await replyFor(first.orderId, 2);
    expect(reply.key).toBe(paymentRoutingKeys.paymentDeclined);
    expect(callsFor(first.orderId)).toHaveLength(1);
  });
});

describe('a payment that answers late or never', () => {
  it('replies nothing at first to a timeout charge, then succeeds after the configured delay', async () => {
    const c = charge('timeout');
    const sentAt = Date.now();
    await send(c);
    await waitFor(async () => (await paymentRows(c.orderId))[0]);
    expect(await paymentRows(c.orderId)).toMatchObject([{ kind: 'charge', status: 'pending', simulate: 'timeout' }]);
    expect(repliesTo(c.orderId)).toEqual([]);

    const reply = await replyFor(c.orderId);
    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(TIMEOUT_REPLY_MS);
    expect(reply.key).toBe(paymentRoutingKeys.paymentSucceeded);
    const parsed = paymentSucceededReplySchema.parse(reply.body);
    expect(parsed).toMatchObject({ orderId: c.orderId, causationId: c.messageId, payload: { amount: 4_999 } });
    expect(await paymentRows(c.orderId)).toMatchObject([{ payment_id: parsed.payload.paymentId, status: 'succeeded' }]);
  });

  it('never replies to a hang charge, and does not occupy the consumer', async () => {
    const c = charge('hang');
    await send(c);
    await waitFor(async () => (await paymentRows(c.orderId))[0]);
    await settled(); // later charges are still handled
    await new Promise((r) => setTimeout(r, TIMEOUT_REPLY_MS * 2));
    expect(repliesTo(c.orderId)).toEqual([]);
    expect(await paymentRows(c.orderId)).toMatchObject([{ status: 'pending', reply_at: null }]);
  });

  it('replies once to a timeout charge delivered twice, or resent with a new message id', async () => {
    const c = charge('timeout');
    await send(c);
    await send(c);
    await send(charge('timeout', { orderId: c.orderId, correlationId: c.orderId }));
    await replyFor(c.orderId);
    await settled();
    await new Promise((r) => setTimeout(r, TIMEOUT_REPLY_MS));
    expect(callsFor(c.orderId)).toHaveLength(1); // the duplicate is absorbed, and the resent command finds the pending charge
    expect(repliesTo(c.orderId)).toHaveLength(1);
    expect(await paymentRows(c.orderId)).toHaveLength(1);
  });
});

function refund(orderId: string, paymentId: string, amount = 4_999): RefundPayment {
  return refundPaymentSchema.parse({
    messageId: randomUUID(),
    schemaVersion: 1,
    type: 'RefundPayment',
    orderId,
    correlationId: orderId,
    causationId: randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: { kind: 'system', id: 'order-service' },
    payload: { paymentId, amount },
  });
}
const sendRefund = (c: RefundPayment) => publishMessage(rabbit.channel, topo.exchanges.commands, paymentRoutingKeys.refundPayment, c);

/** A charged order and the id of its payment. */
async function chargedOrder() {
  const c = charge('success');
  await send(c);
  const { payload } = paymentSucceededReplySchema.parse((await replyFor(c.orderId)).body);
  return { orderId: c.orderId, paymentId: payload.paymentId };
}

describe('refunding', () => {
  it('refunds a charged payment, replies PaymentRefunded with the payment, and records the refund', async () => {
    const { orderId, paymentId } = await chargedOrder();
    const r = refund(orderId, paymentId);
    await sendRefund(r);
    const reply = await replyFor(orderId, 2);
    expect(reply.key).toBe(paymentRoutingKeys.paymentRefunded);
    expect(paymentRefundedReplySchema.parse(reply.body)).toMatchObject({
      orderId,
      causationId: r.messageId,
      actor: { kind: 'system', id: 'payment-service' },
      payload: { paymentId },
    });
    expect(await paymentRows(orderId)).toMatchObject([
      { kind: 'charge', status: 'succeeded' },
      { kind: 'refund', status: 'succeeded', amount: 4_999 },
    ]);
    expect(refunds.filter((x) => x.orderId === orderId)).toEqual([{ orderId, paymentId, amount: 4_999 }]);
  });

  it('refunds a timeout charge that succeeded late', async () => {
    const c = charge('timeout');
    await send(c);
    const { payload } = paymentSucceededReplySchema.parse((await replyFor(c.orderId)).body);
    await sendRefund(refund(c.orderId, payload.paymentId));
    expect((await replyFor(c.orderId, 2)).key).toBe(paymentRoutingKeys.paymentRefunded);
  });

  it('refunds once under a duplicate command, and answers a resent refund without calling the provider again', async () => {
    const { orderId, paymentId } = await chargedOrder();
    const r = refund(orderId, paymentId);
    await sendRefund(r);
    await sendRefund(r);
    await sendRefund(refund(orderId, paymentId));
    await replyFor(orderId, 3);
    await settled();
    expect(refunds.filter((x) => x.orderId === orderId)).toHaveLength(1);
    expect(repliesTo(orderId).map((x) => x.key)).toEqual([
      paymentRoutingKeys.paymentSucceeded,
      paymentRoutingKeys.paymentRefunded,
      paymentRoutingKeys.paymentRefunded,
    ]);
    expect((await paymentRows(orderId)).filter((x) => x.kind === 'refund')).toHaveLength(1);
  });

  it.each([
    ['an order that was never charged', async () => ({ orderId: randomUUID(), paymentId: randomUUID() })],
    ['a payment id that is not the order\'s charge', async () => ({ ...(await chargedOrder()), paymentId: randomUUID() })],
    [
      'a charge the provider never answered',
      async () => {
        const c = charge('hang');
        await send(c);
        await waitFor(async () => (await paymentRows(c.orderId))[0]);
        const [row] = await paymentRows(c.orderId);
        return { orderId: c.orderId, paymentId: row.payment_id as string };
      },
    ],
    [
      'a charge that was declined',
      async () => {
        const c = charge('decline');
        await send(c);
        await replyFor(c.orderId);
        return { orderId: c.orderId, paymentId: randomUUID() };
      },
    ],
  ])('dead-letters a refund for %s, replying nothing and refunding nothing', async (_name, setup) => {
    const { orderId, paymentId } = await setup();
    const before = repliesTo(orderId).length;
    const r = refund(orderId, paymentId);
    await sendRefund(r);
    const dlq = deadLetterQueueName(topo.queues.paymentCommands);
    const dead = await waitFor(async () => {
      for (;;) {
        const m = await rabbit.channel.get(dlq, { noAck: true });
        if (!m) return undefined;
        if (JSON.parse(m.content.toString()).messageId === r.messageId) return m;
      }
    }, 5000, 20);
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'payment-service', 'x-attempt': 4 });
    expect(repliesTo(orderId)).toHaveLength(before);
    expect(refunds.filter((x) => x.orderId === orderId)).toEqual([]);
  });
});

describe('messages it cannot read', () => {
  const unreadable: [string, (c: ChargePayment) => object, string | RegExp][] = [
    ['a payload of the wrong shape', (c) => ({ ...c, payload: { amount: 'lots', simulate: 'success' } }), /^invalid message: payload\.amount/],
    ['a type no payment command has', (c) => ({ ...c, type: 'ShipPayment' }), 'unknown message type "ShipPayment"'],
    ['a schema version it cannot read', (c) => ({ ...c, schemaVersion: 2 }), 'unsupported schemaVersion 2'],
  ];

  it.each(unreadable)('sends %s straight to the DLQ, untried and unanswered, with its failure context', async (_name, make, reason) => {
    const c = charge('success');
    const bad = make(c) as ChargePayment;
    await publishMessage(rabbit.channel, topo.exchanges.commands, paymentRoutingKeys.chargePayment, bad);

    const dlq = deadLetterQueueName(topo.queues.paymentCommands);
    const dead = await waitFor(async () => {
      for (;;) {
        const m = await rabbit.channel.get(dlq, { noAck: true });
        if (!m) return undefined;
        if (JSON.parse(m.content.toString()).messageId === c.messageId) return m;
      }
    }, 5000, 20);
    expect(dead.properties.headers).toMatchObject({
      'x-attempt': 1,
      'x-failed-service': 'payment-service',
      'x-original-queue': topo.queues.paymentCommands,
    });
    expect(String(dead.properties.headers!['x-failure-reason'])).toMatch(reason instanceof RegExp ? reason : new RegExp(`^${reason}$`));
    expect(Date.parse(dead.properties.headers!['x-failed-at'])).not.toBeNaN();
    expect(JSON.parse(dead.content.toString())).toEqual(bad);
    expect(repliesTo(c.orderId)).toEqual([]);
    expect(await paymentRows(c.orderId)).toEqual([]);
    for (let tier = 1; tier <= 3; tier++) expect((await rabbit.channel.checkQueue(retryQueueName(topo.queues.paymentCommands, tier))).messageCount).toBe(0);
  });
});

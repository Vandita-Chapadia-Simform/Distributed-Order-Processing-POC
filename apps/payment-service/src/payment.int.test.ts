import { randomUUID } from 'node:crypto';
import {
  chargePaymentSchema,
  paymentDeclinedReplySchema,
  paymentRoutingKeys,
  paymentSucceededReplySchema,
  type ChargePayment,
  type SimulationMode,
} from '@dop/contracts';
import { connectRabbit, declareTopology, deadLetterQueueName, deleteTopology, publishMessage, systemTopology, type Rabbit } from '@dop/messaging';
import { createTestDb, testPrefix, testUrls, waitFor, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { paymentMigrations } from './migrations';
import { startPayment, type RunningPayment } from './payment';
import { mockProvider, type ChargeRequest, type PaymentProvider } from './provider';

let db: TestDb;
let rabbit: Rabbit;
let payment: RunningPayment;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });

/** What the provider was asked, so tests can see how often it was called and on which attempt. */
const calls: ChargeRequest[] = [];
const provider: PaymentProvider = {
  charge(request) {
    calls.push(request);
    return mockProvider().charge(request);
  },
};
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
  payment = await startPayment({ pool: db.pool, rabbit: await connectRabbit(testUrls.rabbit), topology: topo, provider, relayPollMs: 20 });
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

describe('failures', () => {
  it('dead-letters a charge in a mode the provider does not support yet, after the retry tiers', async () => {
    const c = charge('hang');
    await send(c);
    const dlq = deadLetterQueueName(topo.queues.paymentCommands);
    const dead = await waitFor(async () => {
      for (;;) {
        const m = await rabbit.channel.get(dlq, { noAck: true });
        if (!m) return undefined;
        if (JSON.parse(m.content.toString()).messageId === c.messageId) return m;
      }
    }, 5000, 20);
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'payment-service', 'x-attempt': 4 });
    expect(repliesTo(c.orderId)).toEqual([]);
    expect(await paymentRows(c.orderId)).toEqual([]);
  });
});

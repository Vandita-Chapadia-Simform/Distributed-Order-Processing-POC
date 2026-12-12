import { describe, expect, it } from 'vitest';
import { seedCatalogue } from './catalogue';
import { decide, fold, type OrderCommand, type OrderEvent, type PlaceOrder } from './order';
import { nextCommands, outstandingCommand } from './saga';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const RESERVATION = '22222222-2222-4222-8222-222222222222';
const PAYMENT = '33333333-3333-4333-8333-333333333333';
const place: PlaceOrder = {
  type: 'PlaceOrder',
  orderId: ORDER_ID,
  customerId: 'c1',
  lines: [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }],
  simulate: 'flaky',
};
const reserved: OrderCommand = { type: 'RecordStockReserved', reservationId: RESERVATION };
const outOfStock: OrderCommand = { type: 'RecordOutOfStock', missingLines: [{ sku: 'SKU-WIDGET', requested: 2, available: 0 }] };
const paid: OrderCommand = { type: 'RecordPaymentSucceeded', paymentId: PAYMENT, amount: 1 };
const committed: OrderCommand = { type: 'RecordStockCommitted', reservationId: RESERVATION };
const declined: OrderCommand = { type: 'RecordPaymentDeclined', reason: 'card_declined' };
const released: OrderCommand = { type: 'RecordStockReleased', reservationId: RESERVATION };
const timedOut: OrderCommand = { type: 'RecordPaymentTimedOut', deadlineAt: '2026-12-13T10:00:30.000Z' };
const refunded: OrderCommand = { type: 'RecordPaymentRefunded', paymentId: PAYMENT };

const placed = decide(null, place, seedCatalogue);
const total = (placed[0] as { payload: { totalCents: number } }).payload.totalCents;

/** Apply commands in turn; returns the history and what the saga sent at each step. */
function run(...commands: (OrderCommand | PlaceOrder)[]) {
  const history: OrderEvent[] = [];
  const sent: ReturnType<typeof nextCommands>[] = [];
  for (const command of commands) {
    const before = fold(ORDER_ID, history);
    const events = decide(before, command, seedCatalogue);
    sent.push(nextCommands(before, events));
    history.push(...events);
  }
  return { history, sent, state: fold(ORDER_ID, history) };
}

describe('saga: what is outstanding for an order', () => {
  it('waits on one command per step: reserve, then charge, then commit, then nothing', () => {
    const waiting = (...commands: OrderCommand[]) => outstandingCommand(run(place, ...commands).state);
    expect(waiting()).toBe('ReserveStock');
    expect(waiting(reserved)).toBe('ChargePayment');
    expect(waiting(reserved, paid)).toBe('CommitStock');
    expect(waiting(reserved, paid, committed)).toBeNull();
    expect(waiting(reserved, declined)).toBe('ReleaseStock');
    expect(waiting(reserved, declined, released)).toBeNull();
    expect(waiting(reserved, timedOut)).toBe('ReleaseStock');
    expect(waiting(reserved, timedOut, released)).toBeNull();
    expect(waiting(outOfStock)).toBeNull();
    expect(outstandingCommand(null)).toBeNull();
  });
});

describe('saga: next command', () => {
  it('sends ReserveStock with the lines when the order is placed', () => {
    expect(run(place).sent).toEqual([[{ type: 'ReserveStock', lines: [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }] }]]);
  });

  it('sends ChargePayment with the total and the requested simulation mode once the stock is reserved', () => {
    expect(run(place, reserved).sent[1]).toEqual([{ type: 'ChargePayment', amount: total, simulate: 'flaky' }]);
  });

  it('sends CommitStock for the reservation once the payment succeeded', () => {
    expect(run(place, reserved, paid).sent[2]).toEqual([{ type: 'CommitStock', reservationId: RESERVATION }]);
  });

  it('sends ReleaseStock for the reservation once the payment is declined', () => {
    expect(run(place, reserved, declined).sent[2]).toEqual([{ type: 'ReleaseStock', reservationId: RESERVATION }]);
  });

  it('sends nothing once the stock is released and the order has failed', () => {
    expect(run(place, reserved, declined, released).sent[3]).toEqual([]);
  });

  it('sends nothing when the order is confirmed or rejected', () => {
    expect(run(place, reserved, paid, committed).sent[3]).toEqual([]);
    expect(run(place, outOfStock).sent[1]).toEqual([]);
  });

  it('sends nothing for duplicate or late replies, which record no events', () => {
    const { sent } = run(place, reserved, reserved, paid, paid, outOfStock, committed, committed, declined);
    expect(sent.map((s) => s.map((c) => c.type))).toEqual([
      ['ReserveStock'],
      ['ChargePayment'],
      [], // duplicate reserved
      ['CommitStock'],
      [], // duplicate paid
      [], // late out-of-stock
      [],
      [], // duplicate committed
      [], // a decline after the order is paid
    ]);
  });

  it('never has more than one command outstanding for an order', () => {
    const history: OrderEvent[] = [];
    let outstanding = 0;
    for (const command of [place, reserved, reserved, paid, outOfStock, paid, committed, committed] as (OrderCommand | PlaceOrder)[]) {
      const before = fold(ORDER_ID, history);
      const events = decide(before, command, seedCatalogue);
      if (command.type !== 'PlaceOrder' && events.length > 0) outstanding--; // a reply arrived
      outstanding += nextCommands(before, events).length;
      history.push(...events);
      expect(outstanding).toBeLessThanOrEqual(1);
      expect(outstanding === 1).toBe(outstandingCommand(fold(ORDER_ID, history)) !== null);
    }
    expect(outstanding).toBe(0);
  });
});

describe('saga: payment deadline and late payment', () => {
  it('sends ReleaseStock for the reservation when the deadline fires on an order awaiting payment', () => {
    expect(run(place, reserved, timedOut).sent[2]).toEqual([{ type: 'ReleaseStock', reservationId: RESERVATION }]);
  });

  it('sends nothing when the deadline fires on an order that already moved on', () => {
    expect(run(place, reserved, paid, timedOut).sent[3]).toEqual([]);
    expect(run(place, reserved, declined, timedOut).sent[3]).toEqual([]);
  });

  it('sends RefundPayment for a late payment on an expired order, which stays expired', () => {
    const { sent, state } = run(place, reserved, timedOut, released, paid);
    expect(sent[3]).toEqual([]); // the release ends the order
    expect(sent[4]).toEqual([{ type: 'RefundPayment', paymentId: PAYMENT, amount: total }]);
    expect(state).toMatchObject({ status: 'Expired' });
    expect(outstandingCommand(state)).toBe('RefundPayment');
  });

  it('sends nothing more once the refund is recorded', () => {
    const { sent, state } = run(place, reserved, timedOut, released, paid, refunded);
    expect(sent[5]).toEqual([]);
    expect(outstandingCommand(state)).toBeNull();
  });

  it('holds the refund back while the release is outstanding, then sends it, keeping one command at a time', () => {
    const { sent, state } = run(place, reserved, timedOut, paid, released, refunded);
    expect(sent.map((s) => s.map((c) => c.type))).toEqual([
      ['ReserveStock'],
      ['ChargePayment'],
      ['ReleaseStock'], // the deadline
      [], // the late payment: the release is still outstanding
      ['RefundPayment'], // the release is done, the order is still expiring
      [], // the refund is done: expired
    ]);
    expect(state).toMatchObject({ status: 'Expired' });
  });

  it('sends nothing for a duplicate late payment, a duplicate refund or a second deadline', () => {
    const { sent } = run(place, reserved, timedOut, released, paid, paid, refunded, refunded, timedOut);
    expect(sent.slice(5).every((s) => s.length === 0)).toBe(true);
  });
});

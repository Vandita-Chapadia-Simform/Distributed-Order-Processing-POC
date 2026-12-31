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
const cancel: OrderCommand = { type: 'RequestCancellation', reason: 'customer_request' };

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
    expect(waiting(cancel)).toBe('ReserveStock'); // a cancel does not abandon the outstanding command
    expect(waiting(reserved, cancel)).toBe('ChargePayment');
    expect(waiting(reserved, paid, cancel)).toBe('CommitStock');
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

const types = (sent: ReturnType<typeof nextCommands>[]) => sent.map((s) => s.map((c) => c.type));

describe('saga: cancelling', () => {
  it('sends nothing at the cancel itself: the command already outstanding is awaited, not repeated', () => {
    expect(types(run(place, cancel).sent)).toEqual([['ReserveStock'], []]);
    expect(types(run(place, reserved, cancel).sent)).toEqual([['ReserveStock'], ['ChargePayment'], []]);
    expect(types(run(place, reserved, paid, cancel).sent)).toEqual([['ReserveStock'], ['ChargePayment'], ['CommitStock'], []]);
  });

  it('from Placed: releases the stock once it is reserved, then ends', () => {
    const { sent, state } = run(place, cancel, reserved, released);
    expect(types(sent)).toEqual([['ReserveStock'], [], ['ReleaseStock'], []]);
    expect(sent[2]).toEqual([{ type: 'ReleaseStock', reservationId: RESERVATION }]);
    expect(state).toMatchObject({ status: 'Cancelled' });
  });

  it('from Placed: sends nothing when the stock turns out to be out, and ends', () => {
    const { sent, state } = run(place, cancel, outOfStock);
    expect(types(sent)).toEqual([['ReserveStock'], [], []]);
    expect(state).toMatchObject({ status: 'Cancelled' });
  });

  it('from StockReserved with a payment in time: refunds, then releases, one at a time, then ends', () => {
    const { sent, state } = run(place, reserved, cancel, paid, refunded, released);
    expect(types(sent)).toEqual([['ReserveStock'], ['ChargePayment'], [], ['RefundPayment'], ['ReleaseStock'], []]);
    expect(sent[3]).toEqual([{ type: 'RefundPayment', paymentId: PAYMENT, amount: total }]);
    expect(state).toMatchObject({ status: 'Cancelled' });
  });

  it('from StockReserved with a decline: releases only', () => {
    expect(types(run(place, reserved, cancel, declined, released).sent)).toEqual([['ReserveStock'], ['ChargePayment'], [], ['ReleaseStock'], []]);
  });

  it('from StockReserved when the payment deadline fires: releases, and refunds a late payment after the release', () => {
    const { sent, state } = run(place, reserved, cancel, timedOut, paid, released, refunded);
    expect(types(sent)).toEqual([
      ['ReserveStock'],
      ['ChargePayment'],
      [], // the cancel
      ['ReleaseStock'], // the deadline ends the wait for the payment
      [], // the late payment: the release is outstanding
      ['RefundPayment'],
      [],
    ]);
    expect(state).toMatchObject({ status: 'Cancelled' });
  });

  it('from Paid: waits for the commit, then refunds, then releases the committed stock, then ends', () => {
    const { sent, state } = run(place, reserved, paid, cancel, committed, refunded, released);
    expect(types(sent)).toEqual([['ReserveStock'], ['ChargePayment'], ['CommitStock'], [], ['RefundPayment'], ['ReleaseStock'], []]);
    expect(state).toMatchObject({ status: 'Cancelled', stockCommitted: true });
  });

  it('refunds a payment that arrives after the order was cancelled, which stays Cancelled', () => {
    const { sent, state } = run(place, reserved, cancel, declined, released, paid, refunded);
    expect(types(sent).slice(5)).toEqual([['RefundPayment'], []]);
    expect(state).toMatchObject({ status: 'Cancelled' });
  });

  it('sends nothing for duplicates: a second cancel, repeated replies', () => {
    const { sent } = run(place, reserved, paid, cancel, cancel, committed, committed, refunded, refunded, released, released);
    expect(types(sent)).toEqual([
      ['ReserveStock'], ['ChargePayment'], ['CommitStock'],
      [], // cancel
      [], // second cancel
      ['RefundPayment'], // committed
      [], // second committed
      ['ReleaseStock'], // refunded
      [], // second refunded
      [], // released: ends
      [], // second released
    ]);
  });
});

describe('saga: a cancel racing a reply', () => {
  /** What was sent for the order, in all, by a sequence. */
  const all = (...commands: (OrderCommand | PlaceOrder)[]) => run(...commands).sent.flat().map((c) => c.type);
  const count = (list: string[], type: string) => list.filter((t) => t === type).length;

  it('cancel before or after the reserved reply: the stock is released exactly once either way', () => {
    // cancel first: the reply arrives in Cancelling; reply first: the order is StockReserved, so a charge goes out
    const cancelFirst = all(place, cancel, reserved, released);
    const replyFirst = all(place, reserved, cancel, declined, released);
    for (const sent of [cancelFirst, replyFirst]) {
      expect(count(sent, 'ReleaseStock')).toBe(1);
      expect(count(sent, 'RefundPayment')).toBe(0);
    }
    expect(count(cancelFirst, 'ChargePayment')).toBe(0); // a cancelling order is not charged
    expect(run(place, cancel, reserved, released).state?.status).toBe('Cancelled');
    expect(run(place, reserved, cancel, declined, released).state?.status).toBe('Cancelled');
  });

  it('cancel before or after the payment reply: the payment is refunded exactly once when it was taken', () => {
    const cancelFirst = run(place, reserved, cancel, paid, refunded, released);
    const replyFirst = run(place, reserved, paid, cancel, committed, refunded, released);
    for (const { sent, state } of [cancelFirst, replyFirst]) {
      const list = sent.flat().map((c) => c.type);
      expect(count(list, 'RefundPayment')).toBe(1);
      expect(count(list, 'ReleaseStock')).toBe(1);
      expect(state?.status).toBe('Cancelled');
    }
  });

  it('a cancel that arrives with the commit outstanding never confirms the order, and releases the committed stock once', () => {
    const { sent, history, state } = run(place, reserved, paid, cancel, committed, refunded, released);
    expect(history.map((e) => e.type)).not.toContain('OrderConfirmed');
    expect(count(sent.flat().map((c) => c.type), 'ReleaseStock')).toBe(1);
    expect(state?.status).toBe('Cancelled');
  });

  it('a cancel that arrives after the order was confirmed is refused', () => {
    expect(() => run(place, reserved, paid, committed, cancel)).toThrowError(expect.objectContaining({ code: 'order_not_cancellable' }));
  });

  it('keeps one command outstanding at every step of every cancel path', () => {
    const paths: (OrderCommand | PlaceOrder)[][] = [
      [place, cancel, reserved, released],
      [place, cancel, outOfStock],
      [place, reserved, cancel, paid, refunded, released],
      [place, reserved, cancel, declined, released],
      [place, reserved, cancel, timedOut, paid, released, refunded],
      [place, reserved, paid, cancel, committed, refunded, released],
    ];
    for (const path of paths) {
      const history: OrderEvent[] = [];
      for (const command of path) {
        const before = fold(ORDER_ID, history);
        const events = decide(before, command, seedCatalogue);
        history.push(...events);
        const sent = nextCommands(before, events);
        expect(sent.length).toBeLessThanOrEqual(1);
      }
      const final = fold(ORDER_ID, history);
      expect(outstandingCommand(final)).toBeNull(); // every path ends with nothing outstanding
    }
  });
});

describe('saga: the Reservation deadline', () => {
  const unanswered: OrderCommand = { type: 'RecordReservationTimedOut', deadlineAt: '2026-12-13T10:01:00.000Z' };

  it('sends nothing at the deadline, one release for a Late reservation, and nothing for repeats', () => {
    const { sent, state } = run(place, unanswered, reserved, reserved, released, released);
    expect(sent).toEqual([
      [{ type: 'ReserveStock', lines: expect.any(Array) }],
      [], // the deadline: nothing is reserved yet, so there is nothing to release
      [{ type: 'ReleaseStock', reservationId: RESERVATION }],
      [],
      [],
      [],
    ]);
    expect(state).toMatchObject({ status: 'Expired' });
    expect(outstandingCommand(state)).toBeNull();
  });

  it('sends the same for an order cancelled while its reservation was outstanding', () => {
    const { sent, state } = run(place, cancel, unanswered, reserved, reserved, released);
    expect(types(sent)).toEqual([['ReserveStock'], [], [], ['ReleaseStock'], [], []]);
    expect(state).toMatchObject({ status: 'Cancelled' });
    expect(outstandingCommand(state)).toBeNull();
  });
});

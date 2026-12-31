import { describe, expect, it } from 'vitest';
import { seedCatalogue } from './catalogue';
import { DomainError, decide, evolve, fold, type OrderCommand, type OrderEvent, type OrderPlaced, type PlaceOrder } from './order';

const place = (over: Partial<PlaceOrder> = {}): PlaceOrder => ({
  type: 'PlaceOrder',
  orderId: '11111111-1111-4111-8111-111111111111',
  customerId: 'c1',
  lines: [{ sku: 'SKU-WIDGET', qty: 2 }],
  simulate: 'success',
  ...over,
});

describe('Order aggregate: placing an order', () => {
  it('records OrderPlaced with unit prices from the catalogue fixed in the event', () => {
    const events = decide(null, place(), { 'SKU-WIDGET': 1999 });
    expect(events).toEqual([
      {
        type: 'OrderPlaced',
        payload: {
          customerId: 'c1',
          lines: [{ sku: 'SKU-WIDGET', qty: 2, unitPriceCents: 1999 }],
          totalCents: 3998,
          simulate: 'success',
        },
      },
    ]);
  });

  it('is not affected by later catalogue price changes once recorded', () => {
    const [event] = decide(null, place(), { 'SKU-WIDGET': 1999 });
    const state = evolve(null, event!, place().orderId);
    // replaying the recorded event never consults the catalogue again
    expect(fold(place().orderId, [event!])).toEqual(state);
    expect(state.totalCents).toBe(3998);
  });

  it('merges repeated SKUs and totals every line', () => {
    const [event] = decide(
      null,
      place({ lines: [{ sku: 'SKU-WIDGET', qty: 1 }, { sku: 'SKU-GADGET', qty: 2 }, { sku: 'SKU-WIDGET', qty: 2 }] }),
      seedCatalogue,
    );
    const { payload } = event as OrderPlaced;
    expect(payload.lines).toEqual([
      { sku: 'SKU-WIDGET', qty: 3, unitPriceCents: seedCatalogue['SKU-WIDGET'] },
      { sku: 'SKU-GADGET', qty: 2, unitPriceCents: seedCatalogue['SKU-GADGET'] },
    ]);
    expect(payload.totalCents).toBe(3 * seedCatalogue['SKU-WIDGET']! + 2 * seedCatalogue['SKU-GADGET']!);
  });

  it('rejects an unknown SKU', () => {
    expect(() => decide(null, place({ lines: [{ sku: 'NOPE', qty: 1 }] }), seedCatalogue)).toThrowError(
      expect.objectContaining({ code: 'unknown_sku' }),
    );
  });

  it('rejects a non-positive quantity', () => {
    expect(() => decide(null, place({ lines: [{ sku: 'SKU-WIDGET', qty: 0 }] }), seedCatalogue)).toThrow(DomainError);
  });

  it('rejects placing an order that already exists', () => {
    const state = fold(place().orderId, decide(null, place(), seedCatalogue));
    expect(() => decide(state, place(), seedCatalogue)).toThrowError(
      expect.objectContaining({ code: 'order_already_placed' }),
    );
  });

  it('evolves to Placed with the order id, customer and total', () => {
    const state = fold(place().orderId, decide(null, place(), seedCatalogue));
    expect(state).toMatchObject({ orderId: place().orderId, status: 'Placed', customerId: 'c1' });
    expect(state?.version).toBe(1);
  });
});

describe('seed catalogue', () => {
  it('includes the demo SKUs with positive integer prices', () => {
    for (const sku of ['SKU-WIDGET', 'SKU-GADGET', 'SKU-RARE', 'SKU-SOLDOUT']) {
      expect(Number.isInteger(seedCatalogue[sku])).toBe(true);
      expect(seedCatalogue[sku]).toBeGreaterThan(0);
    }
  });
});

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const RESERVATION = '22222222-2222-4222-8222-222222222222';
const placed = () => decide(null, place(), seedCatalogue);
const reserved: OrderCommand = { type: 'RecordStockReserved', reservationId: RESERVATION };
const outOfStock: OrderCommand = { type: 'RecordOutOfStock', missingLines: [{ sku: 'SKU-SOLDOUT', requested: 1, available: 0 }] };

describe('Order aggregate: stock reservation outcome', () => {
  it('moves Placed to StockReserved when the stock is reserved', () => {
    const state = fold(ORDER_ID, placed());
    const events = decide(state, reserved, seedCatalogue);
    expect(events).toEqual([{ type: 'StockReserved', payload: { reservationId: RESERVATION } }]);
    const next = fold(ORDER_ID, [...placed(), ...events]);
    expect(next).toMatchObject({ status: 'StockReserved', reservationId: RESERVATION, version: 2 });
  });

  it('moves Placed to Rejected when stock is short, recording the missing lines', () => {
    const events = decide(fold(ORDER_ID, placed()), outOfStock, seedCatalogue);
    expect(events).toEqual([
      { type: 'OrderRejected', payload: { reason: 'out_of_stock', missingLines: [{ sku: 'SKU-SOLDOUT', requested: 1, available: 0 }] } },
    ]);
    expect(fold(ORDER_ID, [...placed(), ...events])).toMatchObject({ status: 'Rejected', version: 2 });
  });

  it.each([
    ['a duplicate reserved reply', [...placed(), { type: 'StockReserved', payload: { reservationId: RESERVATION } } as OrderEvent], reserved],
    ['a late out-of-stock reply after the stock was reserved', [...placed(), { type: 'StockReserved', payload: { reservationId: RESERVATION } } as OrderEvent], outOfStock],
    ['a late reserved reply after rejection', [...placed(), ...decide(fold(ORDER_ID, placed()), outOfStock, seedCatalogue)], reserved],
  ])('records nothing for %s', (_name, history, command) => {
    expect(decide(fold(ORDER_ID, history), command, seedCatalogue)).toEqual([]);
  });

  it('refuses a reply for an order that does not exist', () => {
    expect(() => decide(null, reserved, seedCatalogue)).toThrowError(expect.objectContaining({ code: 'order_not_found' }));
  });
});

const PAYMENT = '33333333-3333-4333-8333-333333333333';
const paid: OrderCommand = { type: 'RecordPaymentSucceeded', paymentId: PAYMENT, amount: 4_000 };
const committed: OrderCommand = { type: 'RecordStockCommitted', reservationId: RESERVATION };

/** The history after applying each command in turn to a freshly placed order. */
function historyAfter(...commands: OrderCommand[]): OrderEvent[] {
  return commands.reduce<OrderEvent[]>((history, command) => [...history, ...decide(fold(ORDER_ID, history), command, seedCatalogue)], placed());
}

describe('Order aggregate: payment and confirmation', () => {
  it('moves StockReserved to Paid when the payment succeeds, recording who was paid and how much', () => {
    const events = decide(fold(ORDER_ID, historyAfter(reserved)), paid, seedCatalogue);
    expect(events).toEqual([{ type: 'PaymentSucceeded', payload: { paymentId: PAYMENT, amount: 4_000 } }]);
    expect(fold(ORDER_ID, historyAfter(reserved, paid))).toMatchObject({ status: 'Paid', paymentId: PAYMENT, version: 3 });
  });

  it('records StockCommitted and OrderConfirmed together when the commit is confirmed, carrying the order total', () => {
    const state = fold(ORDER_ID, historyAfter(reserved, paid));
    expect(decide(state, committed, seedCatalogue)).toEqual([
      { type: 'StockCommitted', payload: { reservationId: RESERVATION } },
      { type: 'OrderConfirmed', payload: { total: state!.totalCents } },
    ]);
    expect(fold(ORDER_ID, historyAfter(reserved, paid, committed))).toMatchObject({ status: 'Confirmed', version: 5 });
  });

  it.each([
    ['a payment before the stock is reserved', [], paid],
    ['a duplicate payment reply', [reserved, paid], paid],
    ['a commit before the payment', [reserved], committed],
    ['a duplicate commit reply', [reserved, paid, committed], committed],
    ['a payment after the order was rejected', [outOfStock], paid],
  ] as const)('records nothing for %s', (_name, commands, command) => {
    expect(decide(fold(ORDER_ID, historyAfter(...commands)), command, seedCatalogue)).toEqual([]);
  });
});

const declined: OrderCommand = { type: 'RecordPaymentDeclined', reason: 'card_declined' };
const released: OrderCommand = { type: 'RecordStockReleased', reservationId: RESERVATION };

describe('Order aggregate: payment failure and compensation', () => {
  it('records PaymentFailed with the reason and waits in ReleasingStock', () => {
    const events = decide(fold(ORDER_ID, historyAfter(reserved)), declined, seedCatalogue);
    expect(events).toEqual([{ type: 'PaymentFailed', payload: { reason: 'card_declined' } }]);
    expect(fold(ORDER_ID, historyAfter(reserved, declined))).toMatchObject({ status: 'ReleasingStock', version: 3 });
  });

  it('ends in PaymentFailed once the release is confirmed, recording the release', () => {
    const state = fold(ORDER_ID, historyAfter(reserved, declined));
    expect(decide(state, released, seedCatalogue)).toEqual([{ type: 'StockReleased', payload: { reservationId: RESERVATION } }]);
    expect(fold(ORDER_ID, historyAfter(reserved, declined, released))).toMatchObject({ status: 'PaymentFailed', version: 4 });
  });

  it.each([
    ['a decline before the stock is reserved', [], declined],
    ['a duplicate decline', [reserved, declined], declined],
    ['a decline after the payment succeeded', [reserved, paid], declined],
    ['a release before any decline', [reserved], released],
    ['a duplicate release reply', [reserved, declined, released], released],
    ['a payment success arriving while the stock is being released', [reserved, declined], paid],
  ] as const)('records nothing for %s', (_name, commands, command) => {
    expect(decide(fold(ORDER_ID, historyAfter(...commands)), command, seedCatalogue)).toEqual([]);
  });
});

const DEADLINE = '2026-12-13T10:00:30.000Z';
const timedOut: OrderCommand = { type: 'RecordPaymentTimedOut', deadlineAt: DEADLINE };
const refunded: OrderCommand = { type: 'RecordPaymentRefunded', paymentId: PAYMENT };
const stateAfter = (...commands: OrderCommand[]) => fold(ORDER_ID, historyAfter(...commands));

describe('Order aggregate: payment deadline and expiry', () => {
  it('records PaymentTimedOut when the deadline fires on an order awaiting payment, and starts expiring', () => {
    expect(decide(stateAfter(reserved), timedOut, seedCatalogue)).toEqual([{ type: 'PaymentTimedOut', payload: { deadlineAt: DEADLINE } }]);
    expect(stateAfter(reserved, timedOut)).toMatchObject({ status: 'Expiring', version: 3 });
  });

  it.each([
    ['before the stock is reserved', []],
    ['after the payment succeeded', [reserved, paid]],
    ['after the order was confirmed', [reserved, paid, committed]],
    ['after the payment was declined', [reserved, declined]],
    ['when the order already timed out', [reserved, timedOut]],
  ] as const)('does nothing when the deadline fires %s', (_name, commands) => {
    expect(decide(stateAfter(...commands), timedOut, seedCatalogue)).toEqual([]);
  });

  it('ends Expired, recording the release and the expiry, once the stock is released', () => {
    const events = decide(stateAfter(reserved, timedOut), released, seedCatalogue);
    expect(events).toEqual([
      { type: 'StockReleased', payload: { reservationId: RESERVATION } },
      { type: 'OrderExpired', payload: { reason: 'payment_timeout' } },
    ]);
    expect(stateAfter(reserved, timedOut, released)).toMatchObject({ status: 'Expired', version: 5 });
  });
});

describe('Order aggregate: late payment', () => {
  it('records LatePaymentIgnored and keeps the state when the payment succeeds after the order expired', () => {
    const state = stateAfter(reserved, timedOut, released);
    expect(decide(state, paid, seedCatalogue)).toEqual([{ type: 'LatePaymentIgnored', payload: { paymentId: PAYMENT } }]);
    expect(stateAfter(reserved, timedOut, released, paid)).toMatchObject({ status: 'Expired', latePaymentId: PAYMENT, version: 6 });
  });

  it('records PaymentRefunded without changing the state of an expired order', () => {
    const state = stateAfter(reserved, timedOut, released, paid);
    expect(decide(state, refunded, seedCatalogue)).toEqual([{ type: 'PaymentRefunded', payload: { paymentId: PAYMENT } }]);
    expect(stateAfter(reserved, timedOut, released, paid, refunded)).toMatchObject({ status: 'Expired', refunded: true, version: 7 });
  });

  it('keeps an expiring order open until the refund is also done, then expires it', () => {
    // the late payment arrives while the stock is still being released
    const late = stateAfter(reserved, timedOut, paid);
    expect(late).toMatchObject({ status: 'Expiring', latePaymentId: PAYMENT, stockReleased: false });

    const released_ = decide(late, released, seedCatalogue);
    expect(released_).toEqual([{ type: 'StockReleased', payload: { reservationId: RESERVATION } }]); // not Expired yet
    const waitingForRefund = stateAfter(reserved, timedOut, paid, released);
    expect(waitingForRefund).toMatchObject({ status: 'Expiring', stockReleased: true });

    expect(decide(waitingForRefund, refunded, seedCatalogue)).toEqual([
      { type: 'PaymentRefunded', payload: { paymentId: PAYMENT } },
      { type: 'OrderExpired', payload: { reason: 'payment_timeout' } },
    ]);
    expect(stateAfter(reserved, timedOut, paid, released, refunded)).toMatchObject({ status: 'Expired', refunded: true });
  });

  it('records PaymentRefunded but keeps expiring while the stock is still being released', () => {
    expect(decide(stateAfter(reserved, timedOut, paid), refunded, seedCatalogue)).toEqual([
      { type: 'PaymentRefunded', payload: { paymentId: PAYMENT } },
    ]);
  });

  it.each([
    ['a second late success', [reserved, timedOut, released, paid], paid],
    ['a refund nobody asked for', [reserved, timedOut, released], refunded],
    ['a second refund reply', [reserved, timedOut, released, paid, refunded], refunded],
    ['a payment decline after expiry', [reserved, timedOut, released], declined],
    ['a refund for a confirmed order', [reserved, paid, committed], refunded],
    ['a late success on a rejected order, which never expired', [outOfStock], paid],
  ] as const)('records nothing for %s', (_name, commands, command) => {
    expect(decide(stateAfter(...(commands as readonly OrderCommand[])), command, seedCatalogue)).toEqual([]);
  });
});

const cancel: OrderCommand = { type: 'RequestCancellation', reason: 'customer_request' };
const CANCEL_EVENT = (fromState: 'Placed' | 'StockReserved' | 'Paid') => ({
  type: 'CancellationRequested',
  payload: { reason: 'customer_request', fromState },
});
const cancelled = { type: 'OrderCancelled', payload: { reason: 'customer_request' } };
const status = (...commands: OrderCommand[]) => stateAfter(...commands)?.status;

describe('Order aggregate: requesting a cancellation', () => {
  it.each([
    ['Placed', [], 'Placed'],
    ['StockReserved', [reserved], 'StockReserved'],
    ['Paid', [reserved, paid], 'Paid'],
  ] as const)('is accepted in %s and starts cancelling, remembering where it came from', (_name, commands, from) => {
    const state = stateAfter(...commands);
    expect(decide(state, cancel, seedCatalogue)).toEqual([CANCEL_EVENT(from)]);
    expect(stateAfter(...commands, cancel)).toMatchObject({ status: 'Cancelling', cancelledFrom: from, cancelReason: 'customer_request' });
  });

  it.each([
    ['Confirmed', [reserved, paid, committed]],
    ['Rejected', [outOfStock]],
    ['PaymentFailed', [reserved, declined, released]],
    ['ReleasingStock', [reserved, declined]],
    ['Expiring', [reserved, timedOut]],
    ['Expired', [reserved, timedOut, released]],
    ['Cancelled', [cancel, outOfStock]],
  ] as const)('is refused in %s', (_name, commands) => {
    expect(() => decide(stateAfter(...(commands as readonly OrderCommand[])), cancel, seedCatalogue)).toThrowError(
      expect.objectContaining({ code: 'order_not_cancellable' }),
    );
  });

  it('records nothing for a second cancel while already cancelling', () => {
    expect(decide(stateAfter(cancel), cancel, seedCatalogue)).toEqual([]);
  });

  it('requires an existing order', () => {
    expect(() => decide(null, cancel, seedCatalogue)).toThrowError(expect.objectContaining({ code: 'order_not_found' }));
  });
});

describe('Order aggregate: cancelling from Placed', () => {
  it('waits for the reserve reply; a reserved reply is recorded without leaving Cancelling', () => {
    expect(decide(stateAfter(cancel), reserved, seedCatalogue)).toEqual([{ type: 'StockReserved', payload: { reservationId: RESERVATION } }]);
    expect(status(cancel, reserved)).toBe('Cancelling');
  });

  it('then waits for the release, and ends Cancelled with it', () => {
    expect(decide(stateAfter(cancel, reserved), released, seedCatalogue)).toEqual([
      { type: 'StockReleased', payload: { reservationId: RESERVATION } },
      cancelled,
    ]);
    expect(stateAfter(cancel, reserved, released)).toMatchObject({ status: 'Cancelled', stockReleased: true });
  });

  it('goes straight to Cancelled when the stock was out, with nothing to compensate', () => {
    expect(decide(stateAfter(cancel), outOfStock, seedCatalogue)).toEqual([cancelled]);
    expect(status(cancel, outOfStock)).toBe('Cancelled');
  });

  it.each([
    ['a payment success, which nobody asked for', [cancel], paid],
    ['a release before the stock was reserved', [cancel], released],
    ['a commit reply', [cancel], committed],
    ['a second reserved reply', [cancel, reserved], reserved],
    ['an out-of-stock reply after the stock was reserved', [cancel, reserved], outOfStock],
  ] as const)('records nothing useful for %s', (_name, commands, command) => {
    const events = decide(stateAfter(...(commands as readonly OrderCommand[])), command, seedCatalogue);
    expect(events.map((e) => e.type)).not.toContain('OrderCancelled');
    expect(events.map((e) => e.type)).not.toContain('PaymentSucceeded');
  });
});

describe('Order aggregate: cancelling from StockReserved', () => {
  it('records a payment that succeeds in time, refunds it, then releases, then ends Cancelled', () => {
    expect(decide(stateAfter(reserved, cancel), paid, seedCatalogue)).toEqual([
      { type: 'PaymentSucceeded', payload: { paymentId: PAYMENT, amount: 4_000 } },
    ]);
    const afterPaid = stateAfter(reserved, cancel, paid);
    expect(afterPaid).toMatchObject({ status: 'Cancelling', paymentId: PAYMENT });
    expect(decide(afterPaid, released, seedCatalogue)).toEqual([]); // the refund comes first

    expect(decide(afterPaid, refunded, seedCatalogue)).toEqual([{ type: 'PaymentRefunded', payload: { paymentId: PAYMENT } }]);
    const afterRefund = stateAfter(reserved, cancel, paid, refunded);
    expect(decide(afterRefund, released, seedCatalogue)).toEqual([
      { type: 'StockReleased', payload: { reservationId: RESERVATION } },
      cancelled,
    ]);
    expect(stateAfter(reserved, cancel, paid, refunded, released)).toMatchObject({ status: 'Cancelled', refunded: true, stockReleased: true });
  });

  it('records a decline, releases the stock and ends Cancelled, with nothing to refund', () => {
    expect(decide(stateAfter(reserved, cancel), declined, seedCatalogue)).toEqual([{ type: 'PaymentFailed', payload: { reason: 'card_declined' } }]);
    expect(status(reserved, cancel, declined)).toBe('Cancelling');
    expect(decide(stateAfter(reserved, cancel, declined), released, seedCatalogue).map((e) => e.type)).toEqual(['StockReleased', 'OrderCancelled']);
  });

  it('treats the Payment deadline as the end of waiting for the payment, then releases the stock', () => {
    expect(decide(stateAfter(reserved, cancel), timedOut, seedCatalogue)).toEqual([{ type: 'PaymentTimedOut', payload: { deadlineAt: DEADLINE } }]);
    expect(status(reserved, cancel, timedOut)).toBe('Cancelling');
    expect(decide(stateAfter(reserved, cancel, timedOut), released, seedCatalogue).map((e) => e.type)).toEqual(['StockReleased', 'OrderCancelled']);
  });

  it('refunds a payment that is late for a cancelling order after the release, and ends Cancelled with the refund', () => {
    const state = stateAfter(reserved, cancel, timedOut);
    expect(decide(state, paid, seedCatalogue)).toEqual([{ type: 'LatePaymentIgnored', payload: { paymentId: PAYMENT } }]);
    const late = stateAfter(reserved, cancel, timedOut, paid);
    expect(decide(late, refunded, seedCatalogue)).toEqual([]); // the release is outstanding first
    expect(decide(late, released, seedCatalogue).map((e) => e.type)).toEqual(['StockReleased']); // not cancelled yet
    const afterRelease = stateAfter(reserved, cancel, timedOut, paid, released);
    expect(afterRelease?.status).toBe('Cancelling');
    expect(decide(afterRelease, refunded, seedCatalogue).map((e) => e.type)).toEqual(['PaymentRefunded', 'OrderCancelled']);
  });

  it('waits for the payment reply before releasing: an early release reply changes nothing', () => {
    expect(decide(stateAfter(reserved, cancel), released, seedCatalogue)).toEqual([]);
  });
});

describe('Order aggregate: cancelling from Paid', () => {
  it('waits for the commit reply, then refunds, then releases the committed stock, then ends Cancelled', () => {
    expect(decide(stateAfter(reserved, paid, cancel), committed, seedCatalogue)).toEqual([
      { type: 'StockCommitted', payload: { reservationId: RESERVATION } }, // no OrderConfirmed
    ]);
    expect(status(reserved, paid, cancel, committed)).toBe('Cancelling');
    expect(decide(stateAfter(reserved, paid, cancel, committed), released, seedCatalogue)).toEqual([]); // refund first
    expect(decide(stateAfter(reserved, paid, cancel, committed), refunded, seedCatalogue)).toEqual([
      { type: 'PaymentRefunded', payload: { paymentId: PAYMENT } },
    ]);
    expect(decide(stateAfter(reserved, paid, cancel, committed, refunded), released, seedCatalogue).map((e) => e.type)).toEqual([
      'StockReleased',
      'OrderCancelled',
    ]);
  });

  it('records nothing for a refund or release before the commit reply arrived', () => {
    expect(decide(stateAfter(reserved, paid, cancel), refunded, seedCatalogue)).toEqual([]);
    expect(decide(stateAfter(reserved, paid, cancel), released, seedCatalogue)).toEqual([]);
  });
});

describe('Order aggregate: a payment after the order was cancelled', () => {
  const done = [reserved, cancel, declined, released] as const;

  it('is recorded as late and refunded, without changing the Cancelled state', () => {
    expect(decide(stateAfter(...done), paid, seedCatalogue)).toEqual([{ type: 'LatePaymentIgnored', payload: { paymentId: PAYMENT } }]);
    expect(decide(stateAfter(...done, paid), refunded, seedCatalogue)).toEqual([{ type: 'PaymentRefunded', payload: { paymentId: PAYMENT } }]);
    expect(status(...done, paid, refunded)).toBe('Cancelled');
  });
});

describe('Order aggregate: the Reservation deadline', () => {
  const unanswered: OrderCommand = { type: 'RecordReservationTimedOut', deadlineAt: DEADLINE };
  const lateReservation = { type: 'LateReservationIgnored', payload: { reservationId: RESERVATION } };

  it('expires an order whose reservation was never answered, at once', () => {
    expect(decide(stateAfter(), unanswered, seedCatalogue)).toEqual([
      { type: 'ReservationTimedOut', payload: { deadlineAt: DEADLINE } },
      { type: 'OrderExpired', payload: { reason: 'reservation_timeout' } },
    ]);
    expect(stateAfter(unanswered)).toMatchObject({ status: 'Expired', version: 3 });
  });

  it('records a Late reservation and its release, and stays Expired', () => {
    expect(decide(stateAfter(unanswered), reserved, seedCatalogue)).toEqual([lateReservation]);
    expect(status(unanswered, reserved)).toBe('Expired');
    expect(decide(stateAfter(unanswered, reserved), released, seedCatalogue)).toEqual([{ type: 'StockReleased', payload: { reservationId: RESERVATION } }]);
    expect(stateAfter(unanswered, reserved, released)).toMatchObject({ status: 'Expired', stockReleased: true, version: 5 });
  });

  it.each([
    ['a second deadline', [unanswered], unanswered],
    ['a deadline after the stock was reserved', [reserved], unanswered],
    ['a deadline after the order was rejected', [outOfStock], unanswered],
    ['a deadline after the order was confirmed', [reserved, paid, committed], unanswered],
    ['a late out-of-stock reply', [unanswered], outOfStock],
    ['a second late reserved reply', [unanswered, reserved], reserved],
    ['a reserved reply after the late one was released', [unanswered, reserved, released], reserved],
    ['a second release', [unanswered, reserved, released], released],
    ['a release nobody asked for', [unanswered], released],
    ['a reserved reply after a payment timeout', [reserved, timedOut, released], reserved],
    ['a reserved reply after a rejection', [outOfStock], reserved],
  ] as const)('records nothing for %s', (_name, commands, command) => {
    expect(decide(stateAfter(...(commands as readonly OrderCommand[])), command, seedCatalogue)).toEqual([]);
  });

  it('ends an order cancelled while its reservation was outstanding, with the reason the customer gave', () => {
    const asked: OrderCommand = { type: 'RequestCancellation', reason: 'changed my mind' };
    expect(decide(stateAfter(asked), unanswered, seedCatalogue)).toEqual([
      { type: 'ReservationTimedOut', payload: { deadlineAt: DEADLINE } },
      { type: 'OrderCancelled', payload: { reason: 'changed my mind' } },
    ]);
    expect(stateAfter(asked, unanswered)).toMatchObject({ status: 'Cancelled', version: 4 });
  });

  it('records a Late reservation of a cancelled order and its release, and stays Cancelled', () => {
    expect(decide(stateAfter(cancel, unanswered), reserved, seedCatalogue)).toEqual([lateReservation]);
    expect(decide(stateAfter(cancel, unanswered, reserved), released, seedCatalogue)).toEqual([{ type: 'StockReleased', payload: { reservationId: RESERVATION } }]);
    expect(stateAfter(cancel, unanswered, reserved, released)).toMatchObject({ status: 'Cancelled', stockReleased: true, version: 6 });
  });

  it.each([
    ['a deadline after the awaited stock was reserved', [cancel, reserved], unanswered],
    ['a deadline after the cancelled order ended', [cancel, reserved, released], unanswered],
    ['a second deadline', [cancel, unanswered], unanswered],
    ['a late out-of-stock reply', [cancel, unanswered], outOfStock],
    ['a second late reserved reply', [cancel, unanswered, reserved], reserved],
    ['a second release', [cancel, unanswered, reserved, released], released],
    ['an order cancelled from StockReserved', [reserved, cancel], unanswered],
    ['an order cancelled from Paid', [reserved, paid, cancel], unanswered],
  ] as const)('records nothing for a cancelled order: %s', (_name, commands, command) => {
    expect(decide(stateAfter(...(commands as readonly OrderCommand[])), command, seedCatalogue)).toEqual([]);
  });

  it('refuses a cancel once the order has expired', () => {
    expect(() => decide(stateAfter(unanswered), cancel, seedCatalogue)).toThrowError(expect.objectContaining({ code: 'order_not_cancellable' }));
  });
});

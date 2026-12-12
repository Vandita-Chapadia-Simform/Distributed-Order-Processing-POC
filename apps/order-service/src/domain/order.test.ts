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

import { describe, expect, it } from 'vitest';
import {
  cancellationRequested,
  latePaymentIgnored,
  orderConfirmed,
  orderCancelled,
  orderExpired,
  orderPlaced,
  orderRejected,
  paymentFailed,
  paymentRefunded,
  paymentSucceeded,
  paymentTimedOut,
  stockCommitted,
  stockReleased,
  stockReserved,
} from './fixtures';
import { applyEvent, toTimelineEntry } from './projection';

describe('order summary projection', () => {
  it('builds the summary from OrderPlaced', () => {
    const event = orderPlaced();
    expect(applyEvent(null, event)).toEqual({
      orderId: event.streamId,
      status: 'Placed',
      customerId: 'c1',
      totalCents: 3998,
      lines: [{ sku: 'SKU-WIDGET', qty: 2, unitPriceCents: 1999 }],
      simulate: 'success',
      placedAt: '2026-12-13T10:00:00.000Z',
      version: 1,
    });
  });

  it('keeps the summary and advances the version for event types it does not know', () => {
    const placed = applyEvent(null, orderPlaced());
    const next = applyEvent(placed, orderPlaced({ type: 'SomethingNew', version: 2, streamId: placed!.orderId, payload: {} }));
    expect(next).toEqual({ ...placed, version: 2 });
  });

  it('shows StockReserved once the stock is reserved', () => {
    const placed = applyEvent(null, orderPlaced())!;
    expect(applyEvent(placed, stockReserved(placed.orderId))).toEqual({ ...placed, status: 'StockReserved', version: 2 });
  });

  it('shows Rejected when the order is rejected', () => {
    const placed = applyEvent(null, orderPlaced())!;
    expect(applyEvent(placed, orderRejected(placed.orderId))).toEqual({ ...placed, status: 'Rejected', version: 2 });
  });

  it('follows the order through Paid and StockCommitted to Confirmed', () => {
    const placed = applyEvent(null, orderPlaced())!;
    const id = placed.orderId;
    const paid = applyEvent(applyEvent(placed, stockReserved(id))!, paymentSucceeded(id))!;
    expect(paid).toMatchObject({ status: 'Paid', version: 3 });
    const committed = applyEvent(paid, stockCommitted(id))!;
    expect(committed).toMatchObject({ status: 'Paid', version: 4 }); // committed, confirmation follows
    expect(applyEvent(committed, orderConfirmed(id))).toMatchObject({ status: 'Confirmed', version: 5 });
  });

  it('shows ReleasingStock after a declined payment and PaymentFailed once the stock is released', () => {
    const reserved = applyEvent(applyEvent(null, orderPlaced()), stockReserved('x'))!;
    const id = reserved.orderId;
    const releasing = applyEvent(reserved, paymentFailed(id))!;
    expect(releasing).toMatchObject({ status: 'ReleasingStock', version: 3 });
    expect(applyEvent(releasing, stockReleased(id))).toMatchObject({ status: 'PaymentFailed', version: 4 });
  });

  it('shows Expiring after the payment deadline, still Expiring once the stock is released, and Expired at the end', () => {
    const reserved = applyEvent(applyEvent(null, orderPlaced()), stockReserved('x'))!;
    const id = reserved.orderId;
    const expiring = applyEvent(reserved, paymentTimedOut(id))!;
    expect(expiring).toMatchObject({ status: 'Expiring', version: 3 });
    const released = applyEvent(expiring, stockReleased(id, 4))!;
    expect(released).toMatchObject({ status: 'Expiring', version: 4 }); // not PaymentFailed: the order did not fail, it expired
    expect(applyEvent(released, orderExpired(id, 5))).toMatchObject({ status: 'Expired', version: 5 });
  });

  it('keeps the status of an expired order for a late payment and its refund, and advances the version', () => {
    const reserved = applyEvent(applyEvent(null, orderPlaced()), stockReserved('x'))!;
    const id = reserved.orderId;
    const expired = [paymentTimedOut(id), stockReleased(id, 4), orderExpired(id, 5)].reduce((s, e) => applyEvent(s, e)!, reserved);
    const late = applyEvent(expired, latePaymentIgnored(id, 6))!;
    expect(late).toMatchObject({ status: 'Expired', version: 6 });
    expect(applyEvent(late, paymentRefunded(id, 7))).toMatchObject({ status: 'Expired', version: 7 });
  });

  it('shows Cancelling from the cancel until the compensations are done, whatever replies arrive meanwhile', () => {
    const placed = applyEvent(null, orderPlaced())!;
    const id = placed.orderId;
    const cancelling = applyEvent(placed, cancellationRequested(id, 'Placed', 2))!;
    expect(cancelling).toMatchObject({ status: 'Cancelling', version: 2 });
    // the reserve reply, then the release, arrive while cancelling: neither moves the status
    const reserved = applyEvent(cancelling, stockReserved(id, 3))!;
    expect(reserved).toMatchObject({ status: 'Cancelling', version: 3 });
    const released = applyEvent(reserved, stockReleased(id, 4))!;
    expect(released).toMatchObject({ status: 'Cancelling', version: 4 });
    expect(applyEvent(released, orderCancelled(id, 5))).toMatchObject({ status: 'Cancelled', version: 5 });
  });

  it('keeps Cancelling when the payment that was awaited succeeds, fails, or times out', () => {
    const reserved = applyEvent(applyEvent(null, orderPlaced()), stockReserved('x'))!;
    const cancelling = applyEvent(reserved, cancellationRequested(reserved.orderId, 'StockReserved', 3))!;
    expect(applyEvent(cancelling, paymentSucceeded(reserved.orderId, 4))).toMatchObject({ status: 'Cancelling' });
    expect(applyEvent(cancelling, paymentFailed(reserved.orderId, 4))).toMatchObject({ status: 'Cancelling' });
    expect(applyEvent(cancelling, paymentTimedOut(reserved.orderId, 4))).toMatchObject({ status: 'Cancelling' });
  });

  it('keeps Cancelled for a late payment and its refund', () => {
    const placed = applyEvent(null, orderPlaced())!;
    const id = placed.orderId;
    const cancelled = [cancellationRequested(id, 'Placed', 2), orderCancelled(id, 3)].reduce((s, e) => applyEvent(s, e)!, placed);
    expect(applyEvent(cancelled, latePaymentIgnored(id, 4))).toMatchObject({ status: 'Cancelled', version: 4 });
  });

  it('rejects an OrderPlaced with a malformed payload', () => {
    expect(() => applyEvent(null, orderPlaced({ payload: { nope: true } }))).toThrow();
  });
});

describe('order timeline entries', () => {
  it('records what happened, who did it and when, for any event', () => {
    const event = paymentSucceeded('11111111-1111-4111-8111-111111111111');
    expect(toTimelineEntry(event)).toEqual({
      version: 3,
      type: 'PaymentSucceeded',
      actor: { kind: 'system', id: 'payment-service' },
      occurredAt: '2026-12-13T10:00:02.000Z',
      payload: event.payload,
    });
  });
});

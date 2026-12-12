import { describe, expect, it } from 'vitest';
import { orderConfirmed, orderPlaced, orderRejected, paymentFailed, paymentSucceeded, stockCommitted, stockReleased, stockReserved } from './fixtures';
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
    const paid = applyEvent(placed, paymentSucceeded(id))!;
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

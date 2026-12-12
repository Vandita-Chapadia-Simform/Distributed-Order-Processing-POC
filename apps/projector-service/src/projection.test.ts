import { describe, expect, it } from 'vitest';
import { orderPlaced, orderRejected, stockReserved } from './fixtures';
import { applyEvent } from './projection';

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

  it('rejects an OrderPlaced with a malformed payload', () => {
    expect(() => applyEvent(null, orderPlaced({ payload: { nope: true } }))).toThrow();
  });
});

import { describe, expect, it } from 'vitest';
import { seedCatalogue } from './catalogue';
import { DomainError, decide, evolve, fold, type PlaceOrder } from './order';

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
    expect(event!.payload.lines).toEqual([
      { sku: 'SKU-WIDGET', qty: 3, unitPriceCents: seedCatalogue['SKU-WIDGET'] },
      { sku: 'SKU-GADGET', qty: 2, unitPriceCents: seedCatalogue['SKU-GADGET'] },
    ]);
    expect(event!.payload.totalCents).toBe(3 * seedCatalogue['SKU-WIDGET']! + 2 * seedCatalogue['SKU-GADGET']!);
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

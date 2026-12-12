import { randomUUID } from 'node:crypto';
import type { EventEnvelope } from '@dop/contracts';

/** An OrderPlaced envelope as order-service publishes it. */
export function orderPlaced(over: Partial<EventEnvelope> = {}, orderId: string = randomUUID()): EventEnvelope {
  return {
    eventId: randomUUID(),
    schemaVersion: 1,
    type: 'OrderPlaced',
    streamId: orderId,
    version: 1,
    occurredAt: '2026-12-13T10:00:00.000Z',
    correlationId: orderId,
    causationId: 'key-1',
    actor: { kind: 'customer', id: 'c1' },
    payload: {
      customerId: 'c1',
      lines: [{ sku: 'SKU-WIDGET', qty: 2, unitPriceCents: 1999 }],
      totalCents: 3998,
      simulate: 'success',
    },
    ...over,
  };
}

export function stockReserved(orderId: string, version = 2): EventEnvelope {
  return orderPlaced(
    { type: 'StockReserved', version, payload: { reservationId: randomUUID() }, actor: { kind: 'system', id: 'inventory-service' } },
    orderId,
  );
}

export function orderRejected(orderId: string, version = 2): EventEnvelope {
  return orderPlaced(
    {
      type: 'OrderRejected',
      version,
      payload: { reason: 'out_of_stock', missingLines: [{ sku: 'SKU-SOLDOUT', requested: 1, available: 0 }] },
      actor: { kind: 'system', id: 'inventory-service' },
    },
    orderId,
  );
}

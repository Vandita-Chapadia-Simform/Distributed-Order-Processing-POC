import { randomUUID } from 'node:crypto';
import type { EventEnvelope } from '@dop/contracts';

/** A Domain event as the order-service writes it to the Stream. */
export function orderEvent(type: string, streamId: string, version: number, payload: unknown): EventEnvelope {
  return {
    eventId: randomUUID(),
    schemaVersion: 1,
    type,
    streamId,
    version,
    occurredAt: new Date().toISOString(),
    correlationId: streamId,
    causationId: null,
    actor: { kind: 'system', id: 'order-service' },
    payload,
  };
}

export const orderPlaced = (orderId: string, customerId: string) =>
  orderEvent('OrderPlaced', orderId, 1, {
    customerId,
    lines: [{ sku: 'SKU-WIDGET', qty: 2, unitPriceCents: 2999 }],
    totalCents: 5998,
    simulate: 'success',
  });

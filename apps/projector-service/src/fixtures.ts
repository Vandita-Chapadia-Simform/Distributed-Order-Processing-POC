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

export function paymentSucceeded(orderId: string, version = 3): EventEnvelope {
  return orderPlaced(
    {
      type: 'PaymentSucceeded',
      version,
      occurredAt: '2026-12-13T10:00:02.000Z',
      payload: { paymentId: randomUUID(), amount: 3998 },
      actor: { kind: 'system', id: 'payment-service' },
    },
    orderId,
  );
}

export function stockCommitted(orderId: string, version = 4): EventEnvelope {
  return orderPlaced(
    {
      type: 'StockCommitted',
      version,
      occurredAt: '2026-12-13T10:00:03.000Z',
      payload: { reservationId: randomUUID() },
      actor: { kind: 'system', id: 'inventory-service' },
    },
    orderId,
  );
}

export function orderConfirmed(orderId: string, version = 5): EventEnvelope {
  return orderPlaced(
    {
      type: 'OrderConfirmed',
      version,
      occurredAt: '2026-12-13T10:00:03.000Z',
      payload: { total: 3998 },
      actor: { kind: 'system', id: 'inventory-service' },
    },
    orderId,
  );
}

export function paymentFailed(orderId: string, version = 3): EventEnvelope {
  return orderPlaced(
    {
      type: 'PaymentFailed',
      version,
      occurredAt: '2026-12-13T10:00:02.000Z',
      payload: { reason: 'card_declined' },
      actor: { kind: 'system', id: 'payment-service' },
    },
    orderId,
  );
}

export function stockReleased(orderId: string, version = 4): EventEnvelope {
  return orderPlaced(
    {
      type: 'StockReleased',
      version,
      occurredAt: '2026-12-13T10:00:03.000Z',
      payload: { reservationId: randomUUID() },
      actor: { kind: 'system', id: 'inventory-service' },
    },
    orderId,
  );
}

const system = (id: string) => ({ kind: 'system' as const, id });

export function paymentTimedOut(orderId: string, version = 3): EventEnvelope {
  return orderPlaced(
    { type: 'PaymentTimedOut', version, occurredAt: '2026-12-13T10:00:30.000Z', payload: { deadlineAt: '2026-12-13T10:00:30.000Z' }, actor: system('payment-deadline') },
    orderId,
  );
}

export function orderExpired(orderId: string, version = 5): EventEnvelope {
  return orderPlaced(
    { type: 'OrderExpired', version, occurredAt: '2026-12-13T10:00:32.000Z', payload: { reason: 'payment_timeout' }, actor: system('inventory-service') },
    orderId,
  );
}

export function reservationTimedOut(orderId: string, version = 2): EventEnvelope {
  return orderPlaced(
    { type: 'ReservationTimedOut', version, occurredAt: '2026-12-13T10:01:00.000Z', payload: { deadlineAt: '2026-12-13T10:01:00.000Z' }, actor: system('reservation-deadline') },
    orderId,
  );
}

export function lateReservationIgnored(orderId: string, version = 4): EventEnvelope {
  return orderPlaced(
    { type: 'LateReservationIgnored', version, occurredAt: '2026-12-13T10:02:00.000Z', payload: { reservationId: randomUUID() }, actor: system('inventory-service') },
    orderId,
  );
}

export function latePaymentIgnored(orderId: string, version = 6): EventEnvelope {
  return orderPlaced(
    { type: 'LatePaymentIgnored', version, occurredAt: '2026-12-13T10:00:45.000Z', payload: { paymentId: randomUUID() }, actor: system('payment-service') },
    orderId,
  );
}

export function paymentRefunded(orderId: string, version = 7): EventEnvelope {
  return orderPlaced(
    { type: 'PaymentRefunded', version, occurredAt: '2026-12-13T10:00:46.000Z', payload: { paymentId: randomUUID() }, actor: system('payment-service') },
    orderId,
  );
}

export function cancellationRequested(orderId: string, fromState: 'Placed' | 'StockReserved' | 'Paid', version: number): EventEnvelope {
  return orderPlaced(
    { type: 'CancellationRequested', version, occurredAt: '2026-12-13T10:00:10.000Z', payload: { reason: 'customer_request', fromState }, actor: { kind: 'customer', id: 'cust-1' } },
    orderId,
  );
}

export function orderCancelled(orderId: string, version: number): EventEnvelope {
  return orderPlaced(
    { type: 'OrderCancelled', version, occurredAt: '2026-12-13T10:00:12.000Z', payload: { reason: 'customer_request' }, actor: system('inventory-service') },
    orderId,
  );
}

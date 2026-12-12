import type { OrderLine, OrderPlacedPayload, SimulationMode } from '@dop/contracts';
import type { Catalogue } from './catalogue';

export type OrderStatus = 'Placed';

export interface OrderState {
  orderId: string;
  status: OrderStatus;
  customerId: string;
  totalCents: number;
  lines: OrderLine[];
  simulate: SimulationMode;
  version: number;
}

export interface OrderPlaced {
  type: 'OrderPlaced';
  payload: OrderPlacedPayload;
}
export type OrderEvent = OrderPlaced;

export interface PlaceOrder {
  type: 'PlaceOrder';
  orderId: string;
  customerId: string;
  lines: { sku: string; qty: number }[];
  simulate: SimulationMode;
}

export type DomainErrorCode = 'unknown_sku' | 'invalid_quantity' | 'order_already_placed';

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

/** Decide which events a command produces. Pure: no I/O, no clock, no ids. */
export function decide(state: OrderState | null, command: PlaceOrder, catalogue: Catalogue): OrderEvent[] {
  if (state) throw new DomainError('order_already_placed', `Order ${state.orderId} was already placed`);

  const qtyBySku = new Map<string, number>();
  for (const { sku, qty } of command.lines) {
    if (!Number.isInteger(qty) || qty <= 0) throw new DomainError('invalid_quantity', `Invalid quantity for ${sku}`);
    qtyBySku.set(sku, (qtyBySku.get(sku) ?? 0) + qty);
  }

  const lines: OrderLine[] = [];
  for (const [sku, qty] of qtyBySku) {
    const unitPriceCents = catalogue[sku];
    if (unitPriceCents === undefined) throw new DomainError('unknown_sku', `Unknown SKU ${sku}`);
    lines.push({ sku, qty, unitPriceCents });
  }

  return [
    {
      type: 'OrderPlaced',
      payload: {
        customerId: command.customerId,
        lines,
        totalCents: lines.reduce((sum, l) => sum + l.qty * l.unitPriceCents, 0),
        simulate: command.simulate,
      },
    },
  ];
}

/** Apply one recorded event to the state. The order id is the event stream's id. */
export function evolve(state: OrderState | null, event: OrderEvent, orderId: string): OrderState {
  switch (event.type) {
    case 'OrderPlaced':
      return {
        orderId,
        status: 'Placed',
        customerId: event.payload.customerId,
        totalCents: event.payload.totalCents,
        lines: event.payload.lines,
        simulate: event.payload.simulate,
        version: (state?.version ?? 0) + 1,
      };
  }
}

export function fold(orderId: string, events: OrderEvent[]): OrderState | null {
  return events.reduce<OrderState | null>((state, e) => evolve(state, e, orderId), null);
}

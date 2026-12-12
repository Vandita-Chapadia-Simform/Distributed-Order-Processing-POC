import type {
  MissingLine,
  OrderLine,
  OrderPlacedPayload,
  OrderRejectedPayload,
  OrderStatus,
  SimulationMode,
} from '@dop/contracts';
import type { Catalogue } from './catalogue';

export type { OrderStatus };

export interface OrderState {
  orderId: string;
  status: OrderStatus;
  customerId: string;
  totalCents: number;
  lines: OrderLine[];
  simulate: SimulationMode;
  reservationId: string | null;
  version: number;
}

// ---- events: facts recorded in the Order history ----

export interface OrderPlaced {
  type: 'OrderPlaced';
  payload: OrderPlacedPayload;
}
export interface StockReserved {
  type: 'StockReserved';
  payload: { reservationId: string };
}
export interface OrderRejected {
  type: 'OrderRejected';
  payload: OrderRejectedPayload;
}
export type OrderEvent = OrderPlaced | StockReserved | OrderRejected;

// ---- commands: what the aggregate is asked to decide on ----

export interface PlaceOrder {
  type: 'PlaceOrder';
  orderId: string;
  customerId: string;
  lines: { sku: string; qty: number }[];
  simulate: SimulationMode;
}
/** The inventory reply "stock reserved", as a command on the aggregate. */
export interface RecordStockReserved {
  type: 'RecordStockReserved';
  reservationId: string;
}
/** The inventory reply "out of stock", as a command on the aggregate. */
export interface RecordOutOfStock {
  type: 'RecordOutOfStock';
  missingLines: MissingLine[];
}
export type OrderCommand = PlaceOrder | RecordStockReserved | RecordOutOfStock;

export type DomainErrorCode = 'unknown_sku' | 'invalid_quantity' | 'order_already_placed' | 'order_not_found';

export class DomainError extends Error {
  constructor(
    readonly code: DomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DomainError';
  }
}

function placeOrder(state: OrderState | null, command: PlaceOrder, catalogue: Catalogue): OrderEvent[] {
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

/**
 * Decide which events a command produces. Pure: no I/O, no clock, no ids.
 * A reply that finds the order past `Placed` (a duplicate or a late one) records nothing.
 */
export function decide(state: OrderState | null, command: OrderCommand, catalogue: Catalogue): OrderEvent[] {
  if (command.type === 'PlaceOrder') return placeOrder(state, command, catalogue);

  if (!state) throw new DomainError('order_not_found', 'No such order');
  if (state.status !== 'Placed') return [];

  switch (command.type) {
    case 'RecordStockReserved':
      return [{ type: 'StockReserved', payload: { reservationId: command.reservationId } }];
    case 'RecordOutOfStock':
      return [{ type: 'OrderRejected', payload: { reason: 'out_of_stock', missingLines: command.missingLines } }];
  }
}

/** Apply one recorded event to the state. The order id is the event stream's id. */
export function evolve(state: OrderState | null, event: OrderEvent, orderId: string): OrderState {
  const version = (state?.version ?? 0) + 1;
  switch (event.type) {
    case 'OrderPlaced':
      return {
        orderId,
        status: 'Placed',
        customerId: event.payload.customerId,
        totalCents: event.payload.totalCents,
        lines: event.payload.lines,
        simulate: event.payload.simulate,
        reservationId: null,
        version,
      };
    case 'StockReserved':
      return { ...state!, status: 'StockReserved', reservationId: event.payload.reservationId, version };
    case 'OrderRejected':
      return { ...state!, status: 'Rejected', version };
  }
}

export function fold(orderId: string, events: OrderEvent[]): OrderState | null {
  return events.reduce<OrderState | null>((state, e) => evolve(state, e, orderId), null);
}

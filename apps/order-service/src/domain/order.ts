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
  paymentId: string | null;
  /** A payment that succeeded after the order stopped waiting for it, until it is refunded. */
  latePaymentId: string | null;
  refunded: boolean;
  stockReleased: boolean;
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
export interface PaymentSucceeded {
  type: 'PaymentSucceeded';
  payload: { paymentId: string; amount: number };
}
export interface StockCommitted {
  type: 'StockCommitted';
  payload: { reservationId: string };
}
export interface OrderConfirmed {
  type: 'OrderConfirmed';
  payload: { total: number };
}
export interface PaymentFailed {
  type: 'PaymentFailed';
  payload: { reason: string };
}
export interface StockReleased {
  type: 'StockReleased';
  payload: { reservationId: string };
}
export interface PaymentTimedOut {
  type: 'PaymentTimedOut';
  payload: { deadlineAt: string };
}
export interface OrderExpired {
  type: 'OrderExpired';
  payload: { reason: string };
}
export interface LatePaymentIgnored {
  type: 'LatePaymentIgnored';
  payload: { paymentId: string };
}
export interface PaymentRefunded {
  type: 'PaymentRefunded';
  payload: { paymentId: string };
}
export type OrderEvent =
  | OrderPlaced
  | StockReserved
  | OrderRejected
  | PaymentSucceeded
  | StockCommitted
  | OrderConfirmed
  | PaymentFailed
  | StockReleased
  | PaymentTimedOut
  | OrderExpired
  | LatePaymentIgnored
  | PaymentRefunded;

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
/** The payment reply "succeeded", as a command on the aggregate. */
export interface RecordPaymentSucceeded {
  type: 'RecordPaymentSucceeded';
  paymentId: string;
  amount: number;
}
/** The inventory reply "committed", as a command on the aggregate. */
export interface RecordStockCommitted {
  type: 'RecordStockCommitted';
  reservationId: string;
}
/** The payment reply "declined", as a command on the aggregate. */
export interface RecordPaymentDeclined {
  type: 'RecordPaymentDeclined';
  reason: string;
}
/** The inventory reply "released", as a command on the aggregate. */
export interface RecordStockReleased {
  type: 'RecordStockReleased';
  reservationId: string;
}
/** The Payment deadline fired: the payment did not answer in time. */
export interface RecordPaymentTimedOut {
  type: 'RecordPaymentTimedOut';
  deadlineAt: string;
}
/** The payment reply "refunded", as a command on the aggregate. */
export interface RecordPaymentRefunded {
  type: 'RecordPaymentRefunded';
  paymentId: string;
}
export type OrderCommand =
  | PlaceOrder
  | RecordStockReserved
  | RecordOutOfStock
  | RecordPaymentSucceeded
  | RecordStockCommitted
  | RecordPaymentDeclined
  | RecordStockReleased
  | RecordPaymentTimedOut
  | RecordPaymentRefunded;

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

const orderExpiredEvent: OrderEvent = { type: 'OrderExpired', payload: { reason: 'payment_timeout' } };

/** Expiring or already Expired: the order is no longer waiting for its payment. */
const isExpiring = (state: OrderState) => state.status === 'Expiring' || state.status === 'Expired';

/** A late payment was recorded and its refund is not done yet. */
export const refundPending = (state: OrderState) => state.latePaymentId !== null && !state.refunded;

/**
 * Decide which events a command produces. Pure: no I/O, no clock, no ids.
 * A reply that does not fit the order's current step (a duplicate or a late one) records nothing.
 */
export function decide(state: OrderState | null, command: OrderCommand, catalogue: Catalogue): OrderEvent[] {
  if (command.type === 'PlaceOrder') return placeOrder(state, command, catalogue);

  if (!state) throw new DomainError('order_not_found', 'No such order');

  switch (command.type) {
    case 'RecordStockReserved':
      return state.status === 'Placed' ? [{ type: 'StockReserved', payload: { reservationId: command.reservationId } }] : [];
    case 'RecordOutOfStock':
      return state.status === 'Placed'
        ? [{ type: 'OrderRejected', payload: { reason: 'out_of_stock', missingLines: command.missingLines } }]
        : [];
    case 'RecordPaymentSucceeded':
      if (state.status === 'StockReserved') {
        return [{ type: 'PaymentSucceeded', payload: { paymentId: command.paymentId, amount: command.amount } }];
      }
      // The order stopped waiting: this is a Late payment, to be refunded.
      return isExpiring(state) && !state.latePaymentId ? [{ type: 'LatePaymentIgnored', payload: { paymentId: command.paymentId } }] : [];
    case 'RecordStockCommitted':
      return state.status === 'Paid'
        ? [
            { type: 'StockCommitted', payload: { reservationId: command.reservationId } },
            { type: 'OrderConfirmed', payload: { total: state.totalCents } },
          ]
        : [];
    case 'RecordPaymentDeclined':
      return state.status === 'StockReserved' ? [{ type: 'PaymentFailed', payload: { reason: command.reason } }] : [];
    case 'RecordStockReleased': {
      const release: OrderEvent = { type: 'StockReleased', payload: { reservationId: command.reservationId } };
      if (state.status === 'ReleasingStock') return [release];
      if (state.status !== 'Expiring' || state.stockReleased) return [];
      return refundPending(state) ? [release] : [release, orderExpiredEvent];
    }
    case 'RecordPaymentTimedOut':
      return state.status === 'StockReserved' ? [{ type: 'PaymentTimedOut', payload: { deadlineAt: command.deadlineAt } }] : [];
    case 'RecordPaymentRefunded': {
      if (!isExpiring(state) || !refundPending(state) || state.latePaymentId !== command.paymentId) return [];
      const refund: OrderEvent = { type: 'PaymentRefunded', payload: { paymentId: command.paymentId } };
      return state.status === 'Expiring' && state.stockReleased ? [refund, orderExpiredEvent] : [refund];
    }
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
        paymentId: null,
        latePaymentId: null,
        refunded: false,
        stockReleased: false,
        version,
      };
    case 'StockReserved':
      return { ...state!, status: 'StockReserved', reservationId: event.payload.reservationId, version };
    case 'OrderRejected':
      return { ...state!, status: 'Rejected', version };
    case 'PaymentSucceeded':
      return { ...state!, status: 'Paid', paymentId: event.payload.paymentId, version };
    case 'StockCommitted':
      return { ...state!, version };
    case 'OrderConfirmed':
      return { ...state!, status: 'Confirmed', version };
    // The decline is recorded at once, but the order is not finished until the stock is back.
    case 'PaymentFailed':
      return { ...state!, status: 'ReleasingStock', version };
    case 'StockReleased':
      // Releasing after a decline ends the order; releasing after a timeout waits for OrderExpired.
      return { ...state!, status: state!.status === 'ReleasingStock' ? 'PaymentFailed' : state!.status, stockReleased: true, version };
    case 'PaymentTimedOut':
      return { ...state!, status: 'Expiring', version };
    case 'OrderExpired':
      return { ...state!, status: 'Expired', version };
    case 'LatePaymentIgnored':
      return { ...state!, latePaymentId: event.payload.paymentId, version };
    case 'PaymentRefunded':
      return { ...state!, refunded: true, version };
  }
}

export function fold(orderId: string, events: OrderEvent[]): OrderState | null {
  return events.reduce<OrderState | null>((state, e) => evolve(state, e, orderId), null);
}

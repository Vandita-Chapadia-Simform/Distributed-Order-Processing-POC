import type {
  CancellableStatus,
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
  /** The Reservation was given up on at its deadline; one that is answered after that is a Late reservation. */
  reservationTimedOut: boolean;
  paymentId: string | null;
  /** A payment that succeeded after the order stopped waiting for it, until it is refunded. */
  latePaymentId: string | null;
  refunded: boolean;
  stockReleased: boolean;
  /** The Payment was answered, or given up on at the deadline. */
  chargeSettled: boolean;
  stockCommitted: boolean;
  /** Where a cancelled order was when the cancel arrived; null unless it is Cancelling or Cancelled. */
  cancelledFrom: CancellableStatus | null;
  cancelReason: string | null;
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
export interface ReservationTimedOut {
  type: 'ReservationTimedOut';
  payload: { deadlineAt: string };
}
export interface LateReservationIgnored {
  type: 'LateReservationIgnored';
  payload: { reservationId: string };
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
export interface CancellationRequested {
  type: 'CancellationRequested';
  payload: { reason: string; fromState: CancellableStatus };
}
export interface OrderCancelled {
  type: 'OrderCancelled';
  payload: { reason: string };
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
  | ReservationTimedOut
  | LateReservationIgnored
  | OrderExpired
  | LatePaymentIgnored
  | PaymentRefunded
  | CancellationRequested
  | OrderCancelled;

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
/** The Reservation deadline fired: the stock reservation was not answered in time. */
export interface RecordReservationTimedOut {
  type: 'RecordReservationTimedOut';
  deadlineAt: string;
}
/** The payment reply "refunded", as a command on the aggregate. */
export interface RecordPaymentRefunded {
  type: 'RecordPaymentRefunded';
  paymentId: string;
}
/** The customer asks to cancel the order. */
export interface RequestCancellation {
  type: 'RequestCancellation';
  reason: string;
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
  | RecordReservationTimedOut
  | RecordPaymentRefunded
  | RequestCancellation;

export type DomainErrorCode = 'unknown_sku' | 'invalid_quantity' | 'order_already_placed' | 'order_not_found' | 'order_not_cancellable';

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

const orderExpiredEvent = (reason: 'payment_timeout' | 'reservation_timeout'): OrderEvent => ({ type: 'OrderExpired', payload: { reason } });

/** The order is no longer waiting for its payment: Expiring, Expired, Cancelling or Cancelled. */
const stoppedWaiting = (state: OrderState) =>
  state.status === 'Expiring' || state.status === 'Expired' || state.status === 'Cancelling' || state.status === 'Cancelled';

/** A late payment was recorded and its refund is not done yet. */
export const refundPending = (state: OrderState) => state.latePaymentId !== null && !state.refunded;

/** A Late reservation was recorded and its stock is not released yet. */
export const lateReleasePending = (state: OrderState) => state.reservationTimedOut && state.reservationId !== null && !state.stockReleased;

const CANCELLABLE: readonly string[] = ['Placed', 'StockReserved', 'Paid'];
const isCancellable = (status: OrderState['status']): status is CancellableStatus => CANCELLABLE.includes(status);

/**
 * The command a Cancelling order still waits on from before the cancel arrived. A cancel never abandons it, so
 * there is still one command outstanding. The wait ends with the reply, or with that step's deadline if it has
 * one (the commit has none); then the order compensates.
 */
export function awaitedBeforeCancel(state: OrderState): 'ReserveStock' | 'ChargePayment' | 'CommitStock' | null {
  switch (state.cancelledFrom) {
    case 'Placed':
      return state.reservationId || state.reservationTimedOut ? null : 'ReserveStock';
    case 'StockReserved':
      return state.chargeSettled ? null : 'ChargePayment';
    case 'Paid':
      return state.stockCommitted ? null : 'CommitStock';
    default:
      return null;
  }
}

/**
 * The next compensation of a Cancelling order, once nothing from before the cancel is awaited.
 * A payment taken in time is refunded before the stock is released. A late payment (one that arrived after
 * the order gave up waiting) is refunded after, because the release was already outstanding when it arrived.
 */
export function compensationDue(state: OrderState): 'RefundPayment' | 'ReleaseStock' | null {
  if (state.paymentId && !state.refunded) return 'RefundPayment';
  if (state.reservationId && !state.stockReleased) return 'ReleaseStock';
  if (state.latePaymentId && !state.refunded) return 'RefundPayment';
  return null;
}

/** The payment a refund gives back. */
export const refundTarget = (state: OrderState) => state.paymentId ?? state.latePaymentId;

/** The event that ends a cancelled order. */
const orderCancelledEvent = (state: OrderState): OrderEvent => ({ type: 'OrderCancelled', payload: { reason: state.cancelReason ?? 'cancelled' } });

/** A Cancelling order that waits on nothing and owes nothing ends Cancelled with the last event. */
function endCancellation(state: OrderState, events: OrderEvent[]): OrderEvent[] {
  if (state.status !== 'Cancelling' || events.length === 0) return events;
  const after = events.reduce<OrderState>((s, e) => evolve(s, e, s.orderId), state);
  if (after.status !== 'Cancelling' || awaitedBeforeCancel(after) !== null || compensationDue(after) !== null) return events;
  return [...events, orderCancelledEvent(after)];
}

/**
 * Decide which events a command produces. Pure: no I/O, no clock, no ids.
 * A reply that does not fit the order's current step (a duplicate or a late one) records nothing.
 */
export function decide(state: OrderState | null, command: OrderCommand, catalogue: Catalogue): OrderEvent[] {
  if (command.type === 'PlaceOrder') return placeOrder(state, command, catalogue);

  if (!state) throw new DomainError('order_not_found', 'No such order');

  return endCancellation(state, decideOn(state, command));
}

function decideOn(state: OrderState, command: Exclude<OrderCommand, PlaceOrder>): OrderEvent[] {
  const cancelling = state.status === 'Cancelling';
  const awaited = cancelling ? awaitedBeforeCancel(state) : null;

  switch (command.type) {
    case 'RequestCancellation':
      if (cancelling) return []; // already on its way
      if (!isCancellable(state.status)) {
        throw new DomainError('order_not_cancellable', `Order ${state.orderId} is ${state.status} and cannot be cancelled`);
      }
      return [{ type: 'CancellationRequested', payload: { reason: command.reason, fromState: state.status } }];
    case 'RecordStockReserved':
      if (state.status === 'Placed' || awaited === 'ReserveStock') {
        return [{ type: 'StockReserved', payload: { reservationId: command.reservationId } }];
      }
      // The order ended without waiting for this: a Late reservation, to be released.
      return state.reservationTimedOut && !state.reservationId
        ? [{ type: 'LateReservationIgnored', payload: { reservationId: command.reservationId } }]
        : [];
    case 'RecordOutOfStock':
      if (state.status === 'Placed') {
        return [{ type: 'OrderRejected', payload: { reason: 'out_of_stock', missingLines: command.missingLines } }];
      }
      // Nothing was reserved, so a cancelling order has nothing to compensate.
      return awaited === 'ReserveStock' ? [orderCancelledEvent(state)] : [];
    case 'RecordPaymentSucceeded':
      if (state.status === 'StockReserved' || awaited === 'ChargePayment') {
        return [{ type: 'PaymentSucceeded', payload: { paymentId: command.paymentId, amount: command.amount } }];
      }
      // The order stopped waiting: this is a Late payment, to be refunded.
      return stoppedWaiting(state) && !state.latePaymentId && !state.paymentId
        ? [{ type: 'LatePaymentIgnored', payload: { paymentId: command.paymentId } }]
        : [];
    case 'RecordStockCommitted':
      if (state.status === 'Paid') {
        return [
          { type: 'StockCommitted', payload: { reservationId: command.reservationId } },
          { type: 'OrderConfirmed', payload: { total: state.totalCents } },
        ];
      }
      return awaited === 'CommitStock' ? [{ type: 'StockCommitted', payload: { reservationId: command.reservationId } }] : [];
    case 'RecordPaymentDeclined':
      return state.status === 'StockReserved' || awaited === 'ChargePayment'
        ? [{ type: 'PaymentFailed', payload: { reason: command.reason } }]
        : [];
    case 'RecordStockReleased': {
      const release: OrderEvent = { type: 'StockReleased', payload: { reservationId: command.reservationId } };
      if (state.status === 'ReleasingStock' || lateReleasePending(state)) return [release];
      if (cancelling) return awaited === null && compensationDue(state) === 'ReleaseStock' ? [release] : [];
      if (state.status !== 'Expiring' || state.stockReleased) return [];
      return refundPending(state) ? [release] : [release, orderExpiredEvent('payment_timeout')];
    }
    case 'RecordPaymentTimedOut':
      return state.status === 'StockReserved' || awaited === 'ChargePayment'
        ? [{ type: 'PaymentTimedOut', payload: { deadlineAt: command.deadlineAt } }]
        : [];
    case 'RecordReservationTimedOut': {
      // Nothing is reserved as far as this order knows, so there is nothing to wait for: it ends now.
      const timeout: OrderEvent = { type: 'ReservationTimedOut', payload: { deadlineAt: command.deadlineAt } };
      if (state.status === 'Placed') return [timeout, orderExpiredEvent('reservation_timeout')];
      return awaited === 'ReserveStock' ? [timeout] : []; // `endCancellation` adds the end
    }
    case 'RecordPaymentRefunded': {
      const refund: OrderEvent = { type: 'PaymentRefunded', payload: { paymentId: command.paymentId } };
      if (cancelling) {
        return awaited === null && compensationDue(state) === 'RefundPayment' && refundTarget(state) === command.paymentId ? [refund] : [];
      }
      if (!stoppedWaiting(state) || !refundPending(state) || state.latePaymentId !== command.paymentId) return [];
      return state.status === 'Expiring' && state.stockReleased ? [refund, orderExpiredEvent('payment_timeout')] : [refund];
    }
  }
}

/** A cancelling order keeps `Cancelling` while the replies it was waiting for are recorded; any other order moves to `next`. */
const stay = (state: OrderState, next: OrderState['status']): OrderState['status'] => (state.status === 'Cancelling' ? 'Cancelling' : next);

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
        reservationTimedOut: false,
        paymentId: null,
        latePaymentId: null,
        refunded: false,
        stockReleased: false,
        chargeSettled: false,
        stockCommitted: false,
        cancelledFrom: null,
        cancelReason: null,
        version,
      };
    case 'StockReserved':
      return { ...state!, status: stay(state!, 'StockReserved'), reservationId: event.payload.reservationId, version };
    case 'OrderRejected':
      return { ...state!, status: 'Rejected', version };
    case 'PaymentSucceeded':
      return { ...state!, status: stay(state!, 'Paid'), paymentId: event.payload.paymentId, chargeSettled: true, version };
    case 'StockCommitted':
      return { ...state!, stockCommitted: true, version };
    case 'OrderConfirmed':
      return { ...state!, status: 'Confirmed', version };
    // The decline is recorded at once, but the order is not finished until the stock is back.
    case 'PaymentFailed':
      return { ...state!, status: stay(state!, 'ReleasingStock'), chargeSettled: true, version };
    case 'StockReleased':
      // Releasing after a decline ends the order; releasing after a timeout waits for OrderExpired.
      return { ...state!, status: state!.status === 'ReleasingStock' ? 'PaymentFailed' : state!.status, stockReleased: true, version };
    case 'PaymentTimedOut':
      return { ...state!, status: stay(state!, 'Expiring'), chargeSettled: true, version };
    case 'ReservationTimedOut':
      return { ...state!, reservationTimedOut: true, version };
    case 'LateReservationIgnored':
      return { ...state!, reservationId: event.payload.reservationId, version };
    case 'CancellationRequested':
      return { ...state!, status: 'Cancelling', cancelledFrom: event.payload.fromState, cancelReason: event.payload.reason, version };
    case 'OrderCancelled':
      return { ...state!, status: 'Cancelled', version };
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

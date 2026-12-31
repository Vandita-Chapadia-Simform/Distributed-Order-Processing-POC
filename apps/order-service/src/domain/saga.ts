import type { SimulationMode } from '@dop/contracts';
import { awaitedBeforeCancel, compensationDue, evolve, lateReleasePending, refundPending, refundTarget, type OrderEvent, type OrderState } from './order';

/** Commands the saga sends to other services. */
export interface ReserveStockCommand {
  type: 'ReserveStock';
  lines: { sku: string; qty: number }[];
}
export interface ChargePaymentCommand {
  type: 'ChargePayment';
  amount: number;
  simulate: SimulationMode;
}
export interface CommitStockCommand {
  type: 'CommitStock';
  reservationId: string;
}
export interface ReleaseStockCommand {
  type: 'ReleaseStock';
  reservationId: string;
}
export interface RefundPaymentCommand {
  type: 'RefundPayment';
  paymentId: string;
  amount: number;
}
export type OrderSagaCommand =
  | ReserveStockCommand
  | ChargePaymentCommand
  | CommitStockCommand
  | ReleaseStockCommand
  | RefundPaymentCommand;

/** The reservation an order holds; every state that acts on it has one. */
function reservationOf(state: OrderState): string {
  if (!state.reservationId) throw new Error(`Order ${state.orderId} is ${state.status} without a reservation`);
  return state.reservationId;
}

/** Refund the late payment, if one was recorded and not refunded yet. */
function refundCommand(state: OrderState): RefundPaymentCommand | null {
  return refundPending(state) ? { type: 'RefundPayment', paymentId: state.latePaymentId!, amount: state.totalCents } : null;
}

/** The command a Cancelling order waits on: the one from before the cancel, then the next compensation. */
function cancellingCommand(state: OrderState): OrderSagaCommand | null {
  switch (awaitedBeforeCancel(state)) {
    case 'ReserveStock':
      return { type: 'ReserveStock', lines: state.lines.map(({ sku, qty }) => ({ sku, qty })) };
    case 'ChargePayment':
      return { type: 'ChargePayment', amount: state.totalCents, simulate: state.simulate };
    case 'CommitStock':
      return { type: 'CommitStock', reservationId: reservationOf(state) };
    case null:
      break;
  }
  switch (compensationDue(state)) {
    case 'RefundPayment':
      return { type: 'RefundPayment', paymentId: refundTarget(state)!, amount: state.totalCents };
    case 'ReleaseStock':
      return { type: 'ReleaseStock', reservationId: reservationOf(state) };
    case null:
      return null;
  }
}

/** The one Command an order in this state waits on, with its data; null when it waits on nothing. */
function commandFor(state: OrderState | null): OrderSagaCommand | null {
  switch (state?.status) {
    case 'Placed':
      return { type: 'ReserveStock', lines: state.lines.map(({ sku, qty }) => ({ sku, qty })) };
    case 'StockReserved':
      return { type: 'ChargePayment', amount: state.totalCents, simulate: state.simulate };
    case 'Paid':
      return { type: 'CommitStock', reservationId: reservationOf(state) };
    case 'ReleasingStock':
      return { type: 'ReleaseStock', reservationId: reservationOf(state) };
    case 'Expiring':
      // Compensations run one at a time: the stock first, then the refund of a late payment.
      if (!state.stockReleased) return { type: 'ReleaseStock', reservationId: reservationOf(state) };
      return refundCommand(state);
    case 'Expired':
      return lateReleasePending(state) ? { type: 'ReleaseStock', reservationId: reservationOf(state) } : refundCommand(state);
    case 'Cancelled':
      return refundCommand(state);
    case 'Cancelling':
      return cancellingCommand(state);
    default:
      return null;
  }
}

/**
 * The Command an order is currently waiting on, if any. Every state waits on at most one,
 * so the saga keeps one outstanding per order and ordering never depends on the broker.
 */
export function outstandingCommand(state: OrderState | null): OrderSagaCommand['type'] | null {
  return commandFor(state)?.type ?? null;
}

/**
 * Commands to send after `events` were recorded on top of `before`. Pure.
 * Events mean a reply arrived, so the order moved on: send the command of the state it reached.
 * No events (a duplicate or late reply) means nothing moved and nothing is sent. Events that leave the
 * order waiting on the same command (a late payment while the stock is still being released) send nothing
 * either, so the command already outstanding is not sent twice. This compares command types: a state that
 * must send the same type again (a second refund, say) has to change what this compares.
 */
export function nextCommands(before: OrderState | null, events: OrderEvent[]): OrderSagaCommand[] {
  if (events.length === 0) return [];
  const after = events.reduce<OrderState | null>((state, event) => evolve(state, event, state?.orderId ?? ''), before);
  const command = commandFor(after);
  if (!command || command.type === commandFor(before)?.type) return [];
  return [command];
}

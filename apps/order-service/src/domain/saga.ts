import type { SimulationMode } from '@dop/contracts';
import { evolve, type OrderEvent, type OrderState } from './order';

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
export type OrderSagaCommand = ReserveStockCommand | ChargePaymentCommand | CommitStockCommand | ReleaseStockCommand;

/** The reservation an order holds; every state that acts on it has one. */
function reservationOf(state: OrderState): string {
  if (!state.reservationId) throw new Error(`Order ${state.orderId} is ${state.status} without a reservation`);
  return state.reservationId;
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
 * No events (a duplicate or late reply) means nothing moved and nothing is sent.
 */
export function nextCommands(before: OrderState | null, events: OrderEvent[]): OrderSagaCommand[] {
  if (events.length === 0) return [];
  const after = events.reduce<OrderState | null>((state, event) => evolve(state, event, state?.orderId ?? ''), before);
  const command = commandFor(after);
  return command ? [command] : [];
}

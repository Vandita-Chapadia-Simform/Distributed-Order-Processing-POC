import { evolve, type OrderEvent, type OrderState } from './order';

/** A Command the saga sends to another service. */
export interface ReserveStockCommand {
  type: 'ReserveStock';
  lines: { sku: string; qty: number }[];
}
export type OrderSagaCommand = ReserveStockCommand;

/**
 * The Command an order is currently waiting on, if any. The saga keeps at most one
 * outstanding per order, so ordering never depends on the broker.
 */
export function outstandingCommand(state: OrderState | null): OrderSagaCommand['type'] | null {
  return state?.status === 'Placed' ? 'ReserveStock' : null;
}

/**
 * Commands to send after `events` were recorded on top of `before`. Pure.
 * A command goes out only on a transition from "waiting on nothing" into a state that waits for one.
 */
export function nextCommands(before: OrderState | null, events: OrderEvent[]): OrderSagaCommand[] {
  const commands: OrderSagaCommand[] = [];
  let state = before;
  for (const event of events) {
    const waitingBefore = outstandingCommand(state);
    state = evolve(state, event, state?.orderId ?? '');
    if (waitingBefore === null && outstandingCommand(state) === 'ReserveStock') {
      commands.push({ type: 'ReserveStock', lines: state.lines.map(({ sku, qty }) => ({ sku, qty })) });
    }
  }
  return commands;
}

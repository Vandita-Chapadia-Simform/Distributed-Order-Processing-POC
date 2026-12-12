import { describe, expect, it } from 'vitest';
import { seedCatalogue } from './catalogue';
import { decide, fold, type OrderCommand, type OrderEvent, type PlaceOrder } from './order';
import { nextCommands, outstandingCommand } from './saga';

const ORDER_ID = '11111111-1111-4111-8111-111111111111';
const place: PlaceOrder = {
  type: 'PlaceOrder',
  orderId: ORDER_ID,
  customerId: 'c1',
  lines: [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }],
  simulate: 'success',
};
const placed = decide(null, place, seedCatalogue);
const reserved: OrderCommand = { type: 'RecordStockReserved', reservationId: '22222222-2222-4222-8222-222222222222' };
const outOfStock: OrderCommand = { type: 'RecordOutOfStock', missingLines: [{ sku: 'SKU-WIDGET', requested: 2, available: 0 }] };

describe('saga: what is outstanding for an order', () => {
  it('has a ReserveStock outstanding while Placed, and nothing once a reply is recorded', () => {
    expect(outstandingCommand(fold(ORDER_ID, placed))).toBe('ReserveStock');
    expect(outstandingCommand(fold(ORDER_ID, [...placed, ...decide(fold(ORDER_ID, placed), reserved, seedCatalogue)]))).toBeNull();
    expect(outstandingCommand(fold(ORDER_ID, [...placed, ...decide(fold(ORDER_ID, placed), outOfStock, seedCatalogue)]))).toBeNull();
    expect(outstandingCommand(null)).toBeNull();
  });
});

describe('saga: next command', () => {
  it('sends exactly one ReserveStock carrying the lines when the order is placed', () => {
    expect(nextCommands(null, placed)).toEqual([{ type: 'ReserveStock', lines: [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }] }]);
  });

  it('sends nothing after a reply is recorded', () => {
    const before = fold(ORDER_ID, placed);
    for (const reply of [reserved, outOfStock]) {
      expect(nextCommands(before, decide(before, reply, seedCatalogue))).toEqual([]);
    }
  });

  it('sends nothing for duplicate or late replies, which record no events', () => {
    const reservedState = fold(ORDER_ID, [...placed, ...decide(fold(ORDER_ID, placed), reserved, seedCatalogue)]);
    expect(nextCommands(reservedState, decide(reservedState, reserved, seedCatalogue))).toEqual([]);
  });

  it('never has more than one command outstanding for an order', () => {
    const history: OrderEvent[] = [];
    let outstanding = 0;
    const step = (command: OrderCommand | PlaceOrder) => {
      const before = fold(ORDER_ID, history);
      const events = decide(before, command, seedCatalogue);
      if (command.type !== 'PlaceOrder' && events.length > 0) outstanding--; // a reply arrived
      const sent = nextCommands(before, events);
      outstanding += sent.length;
      history.push(...events);
      expect(outstanding).toBeLessThanOrEqual(1);
      expect(outstanding === 1).toBe(outstandingCommand(fold(ORDER_ID, history)) !== null);
    };
    step(place);
    step(reserved);
    step(reserved);
    step(outOfStock);
    expect(outstanding).toBe(0);
  });
});

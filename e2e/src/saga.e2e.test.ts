import { describe, expect, it } from 'vitest';
import { cancelOrder, eventually, historyOf, newCustomer, placeOrder, summary, timeline, waitForStatus } from './stack';

/**
 * The saga paths, over HTTP against a running stack (`pnpm up`). Each outcome is chosen, not hoped for: the payment
 * provider's `simulate` mode picks how the charge ends, and the seeded SKUs pick the stock (SKU-WIDGET 100,
 * SKU-GADGET 50, SKU-SOLDOUT 0). Two stack settings are assumed, see README ("Demo"):
 *   PAYMENT_DEADLINE_MS < TIMEOUT_REPLY_MS   (an order that times out expires before the late payment arrives)
 *   COMMIT_DELAY_MS of about 2000            (an order stays Paid long enough to be cancelled there)
 */
const SECONDS = 1000;

describe('the order saga, end to end', () => {
  it('happy path: reserve, pay, commit, confirm', async () => {
    const customer = newCustomer('happy');
    const id = await placeOrder(customer, [{ sku: 'SKU-WIDGET', qty: 2 }, { sku: 'SKU-GADGET', qty: 1 }]);

    const confirmed = await waitForStatus(id, 'Confirmed', 60 * SECONDS);
    expect(confirmed).toMatchObject({ orderId: id, customerId: customer, simulate: 'success', totalCents: expect.any(Number) });
    expect(confirmed.lines).toHaveLength(2);

    const { entries } = await timeline(id);
    expect(entries.map((e) => e.type)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentSucceeded', 'StockCommitted', 'OrderConfirmed']);
    expect(entries.map((e) => e.actor.id)).toEqual([customer, 'inventory-service', 'payment-service', 'inventory-service', 'inventory-service']);
  });

  it('payment decline: the stock is released and the order ends as PaymentFailed, with the reason', async () => {
    const id = await placeOrder(newCustomer('decline'), [{ sku: 'SKU-WIDGET', qty: 1 }], 'decline');

    await waitForStatus(id, 'PaymentFailed', 60 * SECONDS);

    const { entries } = await timeline(id);
    expect(entries.map((e) => e.type)).toEqual(['OrderPlaced', 'StockReserved', 'PaymentFailed', 'StockReleased']);
    expect(entries[2]!.payload).toMatchObject({ reason: 'card_declined' });
  });

  it('out of stock: the order is rejected before any payment is attempted', async () => {
    const id = await placeOrder(newCustomer('soldout'), [{ sku: 'SKU-SOLDOUT', qty: 1 }]);

    await waitForStatus(id, 'Rejected', 60 * SECONDS);

    const { entries } = await timeline(id);
    expect(entries.map((e) => e.type)).toEqual(['OrderPlaced', 'OrderRejected']); // no StockReserved, no payment event
    expect(entries[1]!.payload).toMatchObject({ reason: 'out_of_stock', missingLines: [{ sku: 'SKU-SOLDOUT' }] });
  });

  it('timeout with late refund: the order expires and releases its stock, then the late payment is refunded', async () => {
    const id = await placeOrder(newCustomer('timeout'), [{ sku: 'SKU-WIDGET', qty: 1 }], 'timeout');

    await waitForStatus(id, 'Expired', 120 * SECONDS); // after PAYMENT_DEADLINE_MS
    // The provider answers after TIMEOUT_REPLY_MS: that payment is late, so it is recorded and refunded.
    await eventually('the late payment to be refunded', async () => (await historyOf(id)).includes('PaymentRefunded'), 120 * SECONDS, 250);

    expect(await historyOf(id)).toEqual([
      'OrderPlaced',
      'StockReserved',
      'PaymentTimedOut',
      'StockReleased',
      'OrderExpired',
      'LatePaymentIgnored',
      'PaymentRefunded',
    ]);
    expect((await summary(id))?.status).toBe('Expired'); // the refund did not bring it back to life
  });

  it('cancel after paid: the payment is refunded and the stock, even committed, is released', async () => {
    const customer = newCustomer('cancel');
    const id = await placeOrder(customer, [{ sku: 'SKU-WIDGET', qty: 1 }]);

    await waitForStatus(id, 'Paid', 60 * SECONDS); // COMMIT_DELAY_MS keeps it Paid while the commit is held
    const res = await cancelOrder(customer, id);
    expect(res.status).toBe(202); // 409 here means the order already confirmed: start the stack with COMMIT_DELAY_MS=2000

    await waitForStatus(id, 'Cancelled', 60 * SECONDS);

    // One compensation at a time: the commit that was outstanding finishes, then the refund, then the release.
    expect(await historyOf(id)).toEqual([
      'OrderPlaced',
      'StockReserved',
      'PaymentSucceeded',
      'CancellationRequested',
      'StockCommitted',
      'PaymentRefunded',
      'StockReleased',
      'OrderCancelled',
    ]);
    const { entries } = await timeline(id);
    expect(entries[3]).toMatchObject({ actor: { id: customer }, payload: { reason: 'changed my mind', fromState: 'Paid' } });
  });
});

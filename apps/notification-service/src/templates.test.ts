import type { SendEmailJob } from '@dop/contracts';
import { describe, expect, it } from 'vitest';
import { recipientFor, renderEmail } from './templates';

const orderId = '7b6f6c1e-5a43-4d8e-9c53-3f1d2a9e8b10';
const job = (template: SendEmailJob['template'], params: SendEmailJob['params'] = {}): SendEmailJob => ({
  to: 'ada@customers.example.test',
  template,
  orderId,
  params,
});

describe('recipientFor', () => {
  it('turns a customer id into a mailbox on the example domain', () => {
    expect(recipientFor('ada')).toBe('ada@customers.example.test');
  });

  it('keeps the address valid for any customer id', () => {
    expect(recipientFor('Ada Lovelace / 42')).toBe('ada-lovelace-42@customers.example.test');
    expect(recipientFor('---')).toBe('customer@customers.example.test');
  });
});

describe('renderEmail', () => {
  it('confirms an order with its total in dollars', () => {
    const mail = renderEmail(job('order-confirmed', { totalCents: 8997 }));
    expect(mail.subject).toBe(`Order ${orderId.slice(0, 8)} confirmed`);
    expect(mail.text).toContain('$89.97');
  });

  it('lists what was out of stock when an order is rejected', () => {
    const mail = renderEmail(job('order-rejected', { missingLines: [{ sku: 'SKU-RARE', requested: 5, available: 3 }] }));
    expect(mail.subject).toBe(`Order ${orderId.slice(0, 8)} could not be placed`);
    expect(mail.text).toContain('SKU-RARE: you asked for 5, we have 3');
  });

  it('says why a payment failed', () => {
    const mail = renderEmail(job('payment-failed', { reason: 'card_declined' }));
    expect(mail.subject).toBe(`Payment for order ${orderId.slice(0, 8)} failed`);
    expect(mail.text).toContain('card_declined');
  });

  it('tells the customer an unpaid order expired', () => {
    const mail = renderEmail(job('order-expired', { reason: 'payment_timeout' }));
    expect(mail.subject).toBe(`Order ${orderId.slice(0, 8)} expired`);
    expect(mail.text).toBe(`Your order ${orderId} expired before payment arrived (payment_timeout). Your items were released.`);
  });

  it('tells the customer an order expired because its items were not reserved in time, without mentioning a payment that never was', () => {
    const mail = renderEmail(job('order-expired', { reason: 'reservation_timeout' }));
    expect(mail.subject).toBe(`Order ${orderId.slice(0, 8)} expired`);
    expect(mail.text).toBe(`Your order ${orderId} expired because we could not reserve your items in time. Nothing was charged.`);
  });

  it('tells the customer an order is cancelled and why', () => {
    const mail = renderEmail(job('order-cancelled', { reason: 'customer_request' }));
    expect(mail.subject).toBe(`Order ${orderId.slice(0, 8)} cancelled`);
    expect(mail.text).toContain('customer_request');
  });

  it('writes a sensible mail even when a fact is missing', () => {
    expect(renderEmail(job('order-confirmed')).text).not.toContain('undefined');
    expect(renderEmail(job('payment-failed')).text).not.toContain('undefined');
  });
});

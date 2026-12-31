import type { SendEmailJob } from '@dop/contracts';

export const RECIPIENT_DOMAIN = 'customers.example.test';

/**
 * The mailbox for a customer. The POC keeps no addresses, so one is derived from the customer id and
 * cleaned to stay a valid local part; Mailpit accepts mail for any address.
 */
export function recipientFor(customerId: string): string {
  const local = customerId
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return `${local || 'customer'}@${RECIPIENT_DOMAIN}`;
}

export interface Email {
  subject: string;
  text: string;
}

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** The mail for a send-email job. Pure: the same job always renders the same mail. */
export function renderEmail({ template, orderId, params }: SendEmailJob): Email {
  const ref = orderId.slice(0, 8);
  const reason = params.reason ?? 'unspecified';
  switch (template) {
    case 'order-confirmed':
      return {
        subject: `Order ${ref} confirmed`,
        text: `Your order ${orderId} is confirmed.${params.totalCents === undefined ? '' : ` We charged ${dollars(params.totalCents)}.`}`,
      };
    case 'order-rejected': {
      const lines = (params.missingLines ?? []).map((l) => `- ${l.sku}: you asked for ${l.requested}, we have ${l.available}`);
      return {
        subject: `Order ${ref} could not be placed`,
        text: [`Your order ${orderId} could not be placed because some items are out of stock:`, ...lines].join('\n'),
      };
    }
    case 'payment-failed':
      return {
        subject: `Payment for order ${ref} failed`,
        text: `The payment for your order ${orderId} failed (${reason}). Nothing was charged and your items were released.`,
      };
    case 'order-expired':
      return {
        subject: `Order ${ref} expired`,
        text:
          reason === 'reservation_timeout'
            ? `Your order ${orderId} expired because we could not reserve your items in time. Nothing was charged.`
            : `Your order ${orderId} expired before payment arrived (${reason}). Your items were released.`,
      };
    case 'order-cancelled':
      return {
        subject: `Order ${ref} cancelled`,
        text: `Your order ${orderId} is cancelled (${reason}). Any payment was refunded and your items were released.`,
      };
  }
}

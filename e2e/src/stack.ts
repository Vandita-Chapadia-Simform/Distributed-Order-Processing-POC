import { orderSummarySchema, orderTimelineSchema, placeOrderResponseSchema, type OrderStatus, type SimulationMode } from '@dop/contracts';
import { randomUUID } from 'node:crypto';

/** Where the stack listens: `pnpm up` publishes these ports. */
export const urls = {
  order: process.env.ORDER_URL ?? 'http://localhost:3001',
  query: process.env.QUERY_URL ?? 'http://localhost:3002',
};

export interface Line {
  sku: string;
  qty: number;
}

/** A customer nobody else uses, so one test cannot see another's orders or mail. */
export const newCustomer = (name: string) => `e2e-${name}-${randomUUID().slice(0, 8)}`;

export async function placeOrder(customer: string, lines: Line[], simulate: SimulationMode = 'success'): Promise<string> {
  const res = await fetch(`${urls.order}/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID(), 'X-Customer-Id': customer },
    body: JSON.stringify({ lines, simulate }),
  });
  if (res.status !== 202) throw new Error(`placing an order answered ${res.status}: ${await res.text()}`);
  return placeOrderResponseSchema.parse(await res.json()).orderId;
}

export const cancelOrder = (customer: string, orderId: string, reason = 'changed my mind') =>
  fetch(`${urls.order}/orders/${orderId}/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Customer-Id': customer },
    body: JSON.stringify({ reason }),
  });

/** The order summary, or undefined while the read model has not caught up (404). */
export async function summary(orderId: string) {
  const res = await fetch(`${urls.query}/orders/${orderId}`);
  return res.status === 200 ? orderSummarySchema.parse(await res.json()) : undefined;
}

export async function timeline(orderId: string) {
  const res = await fetch(`${urls.query}/orders/${orderId}/timeline`);
  if (res.status !== 200) throw new Error(`the timeline of ${orderId} answered ${res.status}`);
  return orderTimelineSchema.parse(await res.json());
}

/** Poll until `probe` returns something, or fail with what was last seen: the stack is eventually consistent. */
export async function eventually<T>(what: string, probe: () => Promise<T | undefined | false>, timeoutMs: number, stepMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

export async function waitForStatus(orderId: string, status: OrderStatus, timeoutMs: number) {
  let seen = 'not visible';
  try {
    return await eventually(
      `order ${orderId} to be ${status}`,
      async () => {
        const s = await summary(orderId);
        seen = s?.status ?? 'not visible';
        return s?.status === status ? s : undefined;
      },
      timeoutMs,
    );
  } catch (err) {
    const hint = status === 'Paid' && seen === 'Confirmed' ? ' The order confirmed without being seen Paid: start the stack with COMMIT_DELAY_MS=2000 (see README, "Demo").' : '';
    throw new Error(`${(err as Error).message} (last seen: ${seen}).${hint}`, { cause: err });
  }
}

/** What happened to an order, in order: the types of its timeline. */
export async function historyOf(orderId: string): Promise<string[]> {
  return (await timeline(orderId)).entries.map((e) => e.type);
}

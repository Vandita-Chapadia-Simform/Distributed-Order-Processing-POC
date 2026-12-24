/** The customer named in X-Customer-Id, if any. */
export const customerIdFrom = (header: unknown): string | undefined =>
  typeof header === 'string' && header.trim() !== '' ? header.trim() : undefined;

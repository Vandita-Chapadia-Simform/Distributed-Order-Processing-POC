import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { healthResponseSchema, sendEmailJobSchema } from './index';

describe('contracts package', () => {
  it('depends at runtime only on zod', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(['zod']);
    expect(pkg.peerDependencies ?? {}).toEqual({});
    expect(pkg.optionalDependencies ?? {}).toEqual({});
  });

  it('accepts a health response and rejects a malformed one', () => {
    expect(healthResponseSchema.parse({ status: 'ok', service: 'order-service' })).toEqual({
      status: 'ok',
      service: 'order-service',
    });
    expect(() => healthResponseSchema.parse({ status: 'up' })).toThrow();
  });

  it('accepts a send-email job for a known template and rejects an unknown one', () => {
    const job = { to: 'ada@customers.example.test', template: 'order-confirmed', orderId: '7b6f6c1e-5a43-4d8e-9c53-3f1d2a9e8b10', params: { totalCents: 100 } };
    expect(sendEmailJobSchema.parse(job)).toEqual(job);
    expect(() => sendEmailJobSchema.parse({ ...job, template: 'order-shipped' })).toThrow();
  });
});

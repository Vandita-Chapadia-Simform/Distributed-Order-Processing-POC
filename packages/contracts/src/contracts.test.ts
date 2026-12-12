import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { healthResponseSchema } from './index';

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
});

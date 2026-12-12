import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { loadConfig } from './index';

const schema = z.object({
  PORT: z.coerce.number().int().default(3000),
  SERVICE_NAME: z.string().min(1),
});

describe('loadConfig', () => {
  it('parses and coerces values, applying defaults', () => {
    expect(loadConfig(schema, { SERVICE_NAME: 'order-service' })).toEqual({
      PORT: 3000,
      SERVICE_NAME: 'order-service',
    });
    expect(loadConfig(schema, { SERVICE_NAME: 'x', PORT: '4001' }).PORT).toBe(4001);
  });

  it('fails fast listing every invalid variable', () => {
    expect(() => loadConfig(schema, { PORT: 'abc' })).toThrowError(/PORT.*SERVICE_NAME|SERVICE_NAME.*PORT/s);
  });
});

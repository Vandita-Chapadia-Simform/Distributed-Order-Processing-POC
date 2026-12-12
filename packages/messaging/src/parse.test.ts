import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { NonRetryableError, parseMessage } from './index';

const schema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ReserveStock'), schemaVersion: z.number(), payload: z.object({ qty: z.number() }) }),
  z.object({ type: z.literal('ReleaseStock'), schemaVersion: z.number(), payload: z.object({}) }),
]);

const good = { type: 'ReserveStock', schemaVersion: 1, payload: { qty: 2 } };

describe('parseMessage', () => {
  it('returns the parsed message', () => {
    expect(parseMessage(schema, good)).toEqual(good);
  });

  it('refuses a schema version it does not support, before looking at the rest', () => {
    const err = catchError(() => parseMessage(schema, { type: 'Whatever', schemaVersion: 2, payload: 'new shape' }));
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(err.message).toBe('unsupported schemaVersion 2');
  });

  it('refuses a message type it does not know', () => {
    const err = catchError(() => parseMessage(schema, { ...good, type: 'ShipStock' }));
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(err.message).toBe('unknown message type "ShipStock"');
  });

  it('refuses a message whose shape is wrong, saying where', () => {
    const err = catchError(() => parseMessage(schema, { ...good, payload: { qty: 'two' } }));
    expect(err).toBeInstanceOf(NonRetryableError);
    expect(err.message).toMatch(/^invalid message: payload\.qty/);
  });

  it('refuses something that is not an object at all', () => {
    for (const raw of [null, 'text', 42, []]) {
      expect(catchError(() => parseMessage(schema, raw))).toBeInstanceOf(NonRetryableError);
    }
  });
});

function catchError(fn: () => unknown): Error {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected it to throw');
}

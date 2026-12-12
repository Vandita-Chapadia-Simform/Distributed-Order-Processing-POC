import { messageEnvelopeSchema } from '@dop/contracts';
import { describe, expect, it } from 'vitest';
import { createMessage } from './index';

const init = {
  type: 'ReserveStock',
  orderId: 'o1',
  correlationId: 'o1',
  causationId: 'cause-1',
  actor: { kind: 'system', id: 'order-service' },
  payload: { lines: [] },
} as const;

describe('createMessage', () => {
  it('builds a valid envelope carrying what the sender gave it', () => {
    const message = createMessage(init);
    expect(messageEnvelopeSchema.parse(message)).toMatchObject(init);
    expect(message.schemaVersion).toBe(1);
  });

  it('gives each message its own id and a current timestamp', () => {
    const [a, b] = [createMessage(init), createMessage(init)];
    expect(a.messageId).not.toBe(b.messageId);
    expect(Math.abs(Date.now() - Date.parse(a.occurredAt))).toBeLessThan(2000);
  });
});

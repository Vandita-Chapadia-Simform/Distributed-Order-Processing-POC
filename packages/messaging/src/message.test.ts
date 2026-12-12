import { messageEnvelopeSchema } from '@dop/contracts';
import { describe, expect, it } from 'vitest';
import { createMessage, createReplyRow } from './index';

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

describe('createReplyRow', () => {
  const command = { messageId: 'cmd-1', orderId: 'o1', correlationId: 'corr-1' };
  const keys = { Charged: 'payment.charged', Refused: 'payment.refused' };

  it('addresses a reply to the order service by type, answering the command', () => {
    const row = createReplyRow('payment-service', keys, command, 'Refused', { reason: 'no' });
    expect(row).toMatchObject({ destination: 'rabbit', routingKey: 'payment.refused' });
    expect(messageEnvelopeSchema.parse(row.message)).toMatchObject({
      type: 'Refused',
      orderId: 'o1',
      correlationId: 'corr-1',
      causationId: 'cmd-1',
      actor: { kind: 'system', id: 'payment-service' },
      payload: { reason: 'no' },
    });
  });
});

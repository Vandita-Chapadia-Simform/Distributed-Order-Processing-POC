import { describe, expect, it } from 'vitest';
import { assertFlakyCanSucceed, mockProvider } from './provider';

const charge = (simulate: Parameters<ReturnType<typeof mockProvider>['charge']>[0]['simulate'], attempt = 0) => ({
  orderId: 'o1',
  amount: 1000,
  simulate,
  attempt,
});

describe('mock payment provider', () => {
  it('succeeds in success mode', async () => {
    expect(await mockProvider().charge(charge('success'))).toEqual({ status: 'succeeded' });
  });

  it('declines in decline mode, with a reason', async () => {
    expect(await mockProvider().charge(charge('decline'))).toEqual({ status: 'declined', reason: 'card_declined' });
  });

  it('fails transiently on the first two attempts in flaky mode, then succeeds', async () => {
    const provider = mockProvider();
    await expect(provider.charge(charge('flaky', 0))).rejects.toThrow(/unavailable/);
    await expect(provider.charge(charge('flaky', 1))).rejects.toThrow(/unavailable/);
    expect(await provider.charge(charge('flaky', 2))).toEqual({ status: 'succeeded' });
  });

  it('fails flaky charges as many times as configured', async () => {
    const provider = mockProvider({ flakyFailures: 1 });
    await expect(provider.charge(charge('flaky', 0))).rejects.toThrow();
    expect(await provider.charge(charge('flaky', 1))).toEqual({ status: 'succeeded' });
    expect(await mockProvider({ flakyFailures: 0 }).charge(charge('flaky', 0))).toEqual({ status: 'succeeded' });
  });

  it('answers a timeout charge later: pending, with the default delay of 45 seconds, or the configured one', async () => {
    expect(await mockProvider().charge(charge('timeout'))).toEqual({ status: 'pending', replyAfterMs: 45_000 });
    expect(await mockProvider({ timeoutReplyMs: 1_500 }).charge(charge('timeout'))).toEqual({ status: 'pending', replyAfterMs: 1_500 });
  });

  it('never answers a hang charge: pending with no reply time', async () => {
    expect(await mockProvider().charge(charge('hang'))).toEqual({ status: 'pending', replyAfterMs: null });
  });

  it('refunds', async () => {
    await expect(mockProvider().refund({ orderId: 'o1', paymentId: 'p1', amount: 1000 })).resolves.toBeUndefined();
  });
});

describe('flaky configuration', () => {
  it('accepts as many failures as the retry tiers can absorb', () => {
    expect(() => assertFlakyCanSucceed(2, 3)).not.toThrow();
    expect(() => assertFlakyCanSucceed(3, 3)).not.toThrow(); // fails on attempts 0-2, succeeds on the last retry
    expect(() => assertFlakyCanSucceed(0, 3)).not.toThrow();
  });

  it('refuses more failures than there are retries, since the charge would end in the DLQ', () => {
    expect(() => assertFlakyCanSucceed(4, 3)).toThrow(/FLAKY_FAILURES/);
  });
});

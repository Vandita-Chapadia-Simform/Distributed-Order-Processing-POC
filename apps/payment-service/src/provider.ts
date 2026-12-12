import type { SimulationMode } from '@dop/contracts';

export type ChargeOutcome = { status: 'succeeded' } | { status: 'declined'; reason: string };

export interface ChargeRequest {
  orderId: string;
  amount: number;
  /** How the order asked the mock provider to behave. */
  simulate: SimulationMode;
  /** Zero-based delivery attempt of the charge command: 0 first time, 1 after the first retry, and so on. */
  attempt: number;
}

/**
 * The port the payment service charges through. Resolving means the provider answered (the card
 * was charged or declined); rejecting means it could not answer now, so the command is retried.
 */
export interface PaymentProvider {
  charge(request: ChargeRequest): Promise<ChargeOutcome>;
}

export const DEFAULT_FLAKY_FAILURES = 2;

/**
 * A provider that behaves as the order asked. `flaky` fails transiently on the first
 * `flakyFailures` delivery attempts, then succeeds; the retry tiers carry it through.
 */
export function mockProvider({ flakyFailures = DEFAULT_FLAKY_FAILURES }: { flakyFailures?: number } = {}): PaymentProvider {
  return {
    async charge({ simulate, attempt }) {
      switch (simulate) {
        case 'success':
          return { status: 'succeeded' };
        case 'decline':
          return { status: 'declined', reason: 'card_declined' };
        case 'flaky':
          if (attempt < flakyFailures) throw new Error('payment provider unavailable');
          return { status: 'succeeded' };
        case 'timeout':
        case 'hang':
          throw new Error(`simulation mode "${simulate}" is not supported yet`);
      }
    },
  };
}

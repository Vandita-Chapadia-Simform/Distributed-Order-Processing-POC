import type { SimulationMode } from '@dop/contracts';

/**
 * What the provider made of a charge. `pending` means it has not answered: it will succeed after
 * `replyAfterMs`, or never when that is null.
 */
export type ChargeOutcome =
  | { status: 'succeeded' }
  | { status: 'declined'; reason: string }
  | { status: 'pending'; replyAfterMs: number | null };

export interface RefundRequest {
  orderId: string;
  /** The charge being given back. */
  paymentId: string;
  amount: number;
}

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
  /** Resolving means the money was given back; rejecting means try again later. */
  refund(request: RefundRequest): Promise<void>;
}

export const DEFAULT_FLAKY_FAILURES = 2;
/** A `timeout` charge succeeds this long after it is sent, which is after the 30 second Payment deadline. */
export const DEFAULT_TIMEOUT_REPLY_MS = 45_000;

/**
 * A charge is delivered once plus once per retry tier. Failing on more deliveries than there are
 * retries would end every flaky charge in the dead-letter queue, so refuse that configuration.
 */
export function assertFlakyCanSucceed(flakyFailures: number, retryTiers: number): void {
  if (flakyFailures > retryTiers) {
    throw new Error(`FLAKY_FAILURES=${flakyFailures} exceeds the ${retryTiers} retry tiers, so a flaky charge could never succeed`);
  }
}

/**
 * A provider that behaves as the order asked. `flaky` fails transiently on the first
 * `flakyFailures` delivery attempts of a charge command, then succeeds; the retry tiers carry it through.
 * The count follows the command's delivery attempt, not stored per-order state: once a charge has
 * succeeded it is answered from the recorded payment and the provider is never asked again.
 */
export function mockProvider({
  flakyFailures = DEFAULT_FLAKY_FAILURES,
  timeoutReplyMs = DEFAULT_TIMEOUT_REPLY_MS,
}: { flakyFailures?: number; timeoutReplyMs?: number } = {}): PaymentProvider {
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
          return { status: 'pending', replyAfterMs: timeoutReplyMs };
        case 'hang':
          return { status: 'pending', replyAfterMs: null };
      }
    },
    async refund() {
      // The mock always gives the money back.
    },
  };
}

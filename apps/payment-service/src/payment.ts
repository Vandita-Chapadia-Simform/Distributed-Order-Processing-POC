import { chargePaymentSchema, refundPaymentSchema } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { consumeQueue, declareTopology, parseMessage, processOnce, rabbitPublisher, type Rabbit, type SystemTopology } from '@dop/messaging';
import { createRelay } from '@dop/outbox';
import { z } from 'zod';
import { chargePayment } from './charge';
import type { PaymentProvider } from './provider';
import { refundPayment } from './refund';
import { startSettler } from './settle';

const commandSchema = z.discriminatedUnion('type', [chargePaymentSchema, refundPaymentSchema]);

export interface PaymentOptions {
  pool: Pool;
  rabbit: Rabbit;
  topology: SystemTopology;
  provider: PaymentProvider;
  relayPollMs?: number;
  /** How often charges the provider answers late are checked for. */
  settlePollMs?: number;
  onError?: (err: unknown) => void;
  /** The broker connection or the commands consumer is gone: the service cannot work until restarted. */
  onLost?: (err: Error) => void;
}

export interface RunningPayment {
  stop(): Promise<void>;
}

/** Wire the service: declare the topology, consume payment commands, relay replies. */
export async function startPayment({
  pool,
  rabbit,
  topology,
  provider,
  relayPollMs = 200,
  settlePollMs = 200,
  onError,
  onLost,
}: PaymentOptions): Promise<RunningPayment> {
  await declareTopology(rabbit.channel, topology.spec);

  // Exactly one relay per service: a second instance would break per-order reply ordering.
  const relay = createRelay({
    pool,
    pollMs: relayPollMs,
    publishers: { rabbit: rabbitPublisher(rabbit.channel, topology.exchanges.replies) },
    onError,
  });
  relay.start();
  const settler = startSettler({ pool, pollMs: settlePollMs, onError });

  const consumer = await consumeQueue({
    channel: rabbit.channel,
    queue: topology.queues.paymentCommands,
    service: 'payment-service',
    retryDelaysMs: topology.spec.retryDelaysMs,
    onCancel: () => onLost?.(new Error(`RabbitMQ cancelled the consumer of ${topology.queues.paymentCommands}`)),
    handler: async (raw, { attempt }) => {
      const command = parseMessage(commandSchema, raw);
      await processOnce(pool, 'payment-service', command.messageId, (client) => {
        switch (command.type) {
          case 'ChargePayment':
            return chargePayment(client, command, provider, attempt);
          case 'RefundPayment':
            return refundPayment(client, command, provider);
        }
      });
    },
  });

  return {
    async stop() {
      await consumer.stop();
      await settler.stop();
      await relay.stop();
      await rabbit.close();
    },
  };
}

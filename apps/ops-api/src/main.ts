import 'reflect-metadata';
import { ORDER_EVENTS_STREAM, PAYMENT_DEADLINE_QUEUE, RESERVATION_DEADLINE_QUEUE, SEND_EMAIL_QUEUE } from '@dop/contracts';
import { loadConfig } from '@dop/config';
import { connectRabbit, declareTopology, parseRetryDelays, systemTopology } from '@dop/messaging';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { closeOnSignals } from '@dop/http';
import { buildApp } from './app';
import { createOps } from './ops';

const config = loadConfig(
  z.object({
    PORT: z.coerce.number().int().positive().default(3006),
    HOST: z.string().default('0.0.0.0'),
    AMQP_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    /** Must match the services': RabbitMQ will not redeclare a queue with a different TTL. */
    RETRY_DELAYS_MS: z.string().optional(),
    /** The Redis Stream that operator actions are recorded in. */
    AUDIT_STREAM: z.string().min(1).default('ops.audit'),
  }),
);

/** Without RabbitMQ there is nothing to inspect: exit so the orchestrator restarts this service. */
const exitOnLostBroker = (err: Error) => {
  console.error('lost RabbitMQ, exiting:', err);
  process.exit(1);
};

const rabbit = await connectRabbit(config.AMQP_URL, { onLost: exitOnLostBroker });
const topology = systemTopology({ retryDelaysMs: parseRetryDelays(config.RETRY_DELAYS_MS) });
await declareTopology(rabbit.channel, topology.spec); // idempotent: the queues exist before anyone looks at them

const redis = new Redis(config.REDIS_URL);
// BullMQ blocks on its connection, so it needs one that never gives up on a request.
const bullConnection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });

const ops = createOps({
  channel: rabbit.channel,
  redis,
  auditStream: config.AUDIT_STREAM,
  topology,
  jobQueues: [
    { name: PAYMENT_DEADLINE_QUEUE, service: 'order-service' },
    { name: RESERVATION_DEADLINE_QUEUE, service: 'order-service' },
    { name: SEND_EMAIL_QUEUE, service: 'notification-service' },
  ],
  streamGroups: [
    { stream: ORDER_EVENTS_STREAM, group: 'projector' },
    { stream: ORDER_EVENTS_STREAM, group: 'analytics' },
    { stream: ORDER_EVENTS_STREAM, group: 'notifications' },
  ],
  bullConnection,
});
const app = await buildApp({ serviceName: 'ops-api', ops, runtime: { ops, rabbit, redis, bullConnection } });
// On SIGTERM or SIGINT, close the app in the order `shutdownPlan` gives (./shutdown.ts); exit 1 if a step failed, else 0.
closeOnSignals(app);

await app.listen(config.PORT, config.HOST);
console.log(`ops-api listening on ${config.HOST}:${config.PORT}`);

import 'reflect-metadata';
import { loadConfig } from '@dop/config';
import { createPool, migrate } from '@dop/db';
import { connectRabbit, parseRetryDelays, systemTopology } from '@dop/messaging';
import { z } from 'zod';
import { closeOnSignals } from '@dop/http';
import { buildApp } from './app';
import { startInventory } from './inventory';
import { inventoryMigrations } from './migrations';

const config = loadConfig(
  z.object({
    PORT: z.coerce.number().int().positive().default(3003),
    HOST: z.string().default('0.0.0.0'),
    DATABASE_URL: z.string().min(1),
    AMQP_URL: z.string().min(1),
    RETRY_DELAYS_MS: z.string().optional(),
    /** Demo lever: hold each CommitStock this long, so an order stays Paid and can be cancelled there. */
    COMMIT_DELAY_MS: z.coerce.number().int().nonnegative().default(0),
  }),
);

/** Without RabbitMQ this service can neither consume nor publish: exit so the orchestrator restarts it. */
const exitOnLostBroker = (err: Error) => {
  console.error('lost RabbitMQ, exiting:', err);
  process.exit(1);
};

const pool = createPool(config.DATABASE_URL);
const applied = await migrate(pool, inventoryMigrations());
if (applied.length > 0) console.log(`inventory-service applied migrations: ${applied.join(', ')}`);

const inventory = await startInventory({
  pool,
  rabbit: await connectRabbit(config.AMQP_URL, { onLost: exitOnLostBroker }),
  topology: systemTopology({ retryDelaysMs: parseRetryDelays(config.RETRY_DELAYS_MS) }),
  commitDelayMs: config.COMMIT_DELAY_MS,
  onError: (err) => console.error('outbox relay error:', err),
  onLost: exitOnLostBroker,
});

const app = await buildApp({ serviceName: 'inventory-service', pool, runtime: { inventory, pool } });
// On SIGTERM or SIGINT, close the app in the order `shutdownPlan` gives (./shutdown.ts); exit 1 if a step failed, else 0.
closeOnSignals(app);

await app.listen(config.PORT, config.HOST);
console.log(`inventory-service listening on ${config.HOST}:${config.PORT}`);

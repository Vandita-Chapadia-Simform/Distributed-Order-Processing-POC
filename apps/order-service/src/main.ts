import { loadConfig } from '@dop/config';
import { z } from 'zod';
import { buildApp } from './app';

const config = loadConfig(
  z.object({
    PORT: z.coerce.number().int().positive().default(3001),
    HOST: z.string().default('0.0.0.0'),
  }),
);

const app = buildApp({ serviceName: 'order-service' });

const shutdown = async () => {
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: config.HOST });
console.log(`order-service listening on ${config.HOST}:${config.PORT}`);

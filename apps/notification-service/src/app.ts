import type { HealthResponse } from '@dop/contracts';
import { registerDocs } from '@dop/docs';
import Fastify from 'fastify';

export function buildApp({ serviceName }: { serviceName: string }) {
  const app = Fastify({ logger: false });
  registerDocs(app, 'notification-service'); // first, so it sees every route below
  app.get('/health', async (): Promise<HealthResponse> => ({ status: 'ok', service: serviceName }));
  return app;
}

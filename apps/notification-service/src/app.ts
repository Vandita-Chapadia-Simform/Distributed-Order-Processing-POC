import type { HealthResponse } from '@dop/contracts';
import Fastify from 'fastify';

export function buildApp({ serviceName }: { serviceName: string }) {
  const app = Fastify({ logger: false });
  app.get('/health', async (): Promise<HealthResponse> => ({ status: 'ok', service: serviceName }));
  return app;
}

import type { HealthResponse } from '@dop/contracts';
import Fastify from 'fastify';

export interface AppOptions {
  serviceName: string;
}

export function buildApp({ serviceName }: AppOptions) {
  const app = Fastify({ logger: false });

  app.get('/health', async (): Promise<HealthResponse> => ({ status: 'ok', service: serviceName }));

  return app;
}

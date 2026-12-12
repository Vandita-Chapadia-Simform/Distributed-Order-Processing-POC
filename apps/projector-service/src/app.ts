import { type HealthResponse, type OrderSummary, type OrderTimeline } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { registerDocs } from '@dop/docs';
import Fastify from 'fastify';
import { z } from 'zod';
import { readTimeline, toSummary } from './projection';

export interface AppOptions {
  serviceName: string;
  pool?: Pool;
}

const idParam = z.object({ id: z.uuid() });

export function buildApp({ serviceName, pool }: AppOptions) {
  const app = Fastify({ logger: false });
  registerDocs(app, 'projector-service'); // first, so it sees every route below

  app.get('/health', async (): Promise<HealthResponse> => ({ status: 'ok', service: serviceName }));

  if (pool) {
    app.get('/orders/:id', async (req, reply): Promise<OrderSummary | void> => {
      const params = idParam.safeParse(req.params);
      if (!params.success) return reply.code(400).send({ error: 'invalid_order_id' });

      const { rows } = await pool.query('SELECT * FROM order_summary WHERE order_id = $1', [params.data.id]);
      if (!rows[0]) {
        // The command side answers before the projection catches up: ask the client to retry.
        return reply.code(404).header('Retry-After', '1').send({ error: 'not_found', message: 'Order not visible yet, retry shortly' });
      }
      return toSummary(rows[0]);
    });

    app.get('/orders/:id/timeline', async (req, reply): Promise<OrderTimeline | void> => {
      const params = idParam.safeParse(req.params);
      if (!params.success) return reply.code(400).send({ error: 'invalid_order_id' });

      const timeline = await readTimeline(pool, params.data.id);
      if (!timeline) {
        return reply.code(404).header('Retry-After', '1').send({ error: 'not_found', message: 'Order not visible yet, retry shortly' });
      }
      return timeline;
    });
  }

  return app;
}

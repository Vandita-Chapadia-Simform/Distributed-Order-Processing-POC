import { type CustomerStats, type HealthResponse, type OrderSummary, type OrderTimeline, type ReadModelsResponse, type RebuildResponse } from '@dop/contracts';
import type { Pool } from '@dop/db';
import { registerDocs } from '@dop/docs';
import Fastify from 'fastify';
import { z } from 'zod';
import { readCustomerStats } from './analytics';
import { readTimeline, RebuildInProgressError, toSummary, type RunningProjector } from './projection';

export interface AppOptions {
  serviceName: string;
  pool?: Pool;
  /** The running read models: their health and rebuilds are served from here. */
  projectors?: RunningProjector[];
}

const idParam = z.object({ id: z.uuid() });

export function buildApp({ serviceName, pool, projectors = [] }: AppOptions) {
  const app = Fastify({ logger: false });
  registerDocs(app, 'projector-service'); // first, so it sees every route below

  // A halted read model (a gap in a stream) stops quietly serving stale reads: the health check says so.
  app.get('/health', async (_req, reply): Promise<HealthResponse | void> => {
    const stopped = projectors.find((p) => p.halted());
    if (stopped) return reply.code(503).send({ status: 'halted', service: serviceName, reason: `${stopped.name}: ${stopped.halted()!.message}` });
    return { status: 'ok', service: serviceName };
  });

  app.get('/admin/read-models', async (): Promise<ReadModelsResponse> => ({
    readModels: await Promise.all(
      projectors.map(async (p) => {
        const { lag, pending } = await p.backlog();
        const halted = p.halted();
        return { name: p.name, group: p.group, state: halted ? ('halted' as const) : ('running' as const), reason: halted?.message ?? null, lag, pending, caughtUp: lag === 0 && pending === 0 };
      }),
    ),
  }));

  app.post('/admin/read-models/:name/rebuild', async (req, reply): Promise<RebuildResponse | void> => {
    const projector = projectors.find((p) => p.name === (req.params as { name: string }).name);
    if (!projector) return reply.code(404).send({ error: 'unknown_read_model' });
    try {
      await projector.rebuild();
    } catch (err) {
      if (err instanceof RebuildInProgressError) return reply.code(409).send({ error: 'rebuild_in_progress', message: err.message });
      throw err;
    }
    return reply.code(202).send({ name: projector.name, group: projector.group, status: 'rebuilding' });
  });

  if (pool) {
    app.get('/customers/:id/stats', async (req, reply): Promise<CustomerStats | void> => {
      const stats = await readCustomerStats(pool, (req.params as { id: string }).id);
      if (!stats) return reply.code(404).send({ error: 'not_found', message: 'No orders seen for this customer' });
      return stats;
    });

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

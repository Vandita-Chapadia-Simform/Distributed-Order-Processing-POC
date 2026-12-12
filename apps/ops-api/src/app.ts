import { OPERATOR_HEADER, type HealthResponse } from '@dop/contracts';
import { registerDocs } from '@dop/docs';
import Fastify from 'fastify';
import { z } from 'zod';
import type { Ops } from './ops';

export interface AppOptions {
  serviceName: string;
  ops?: Ops;
}

const itemParams = z.object({ queue: z.string().min(1), id: z.string().min(1) });
const queueQuery = z.object({ queue: z.string().min(1).optional() });
const limitQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) });

export function buildApp({ serviceName, ops }: AppOptions) {
  const app = Fastify({ logger: false });
  registerDocs(app, 'ops-api'); // first, so it sees every route below

  app.get('/health', async (): Promise<HealthResponse> => ({ status: 'ok', service: serviceName }));
  if (!ops) return app;

  /** The operator who asked: every change is recorded against them, so a request without one is refused. */
  const operatorOf = (headers: Record<string, unknown>) => {
    const raw = headers[OPERATOR_HEADER];
    const id = typeof raw === 'string' ? raw.trim() : '';
    return id === '' ? undefined : { kind: 'operator' as const, id };
  };
  const needOperator = { error: 'operator_required', message: `Send the operator as the ${OPERATOR_HEADER} header` };

  app.get('/dead-letters', async (req, reply) => {
    const query = queueQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_query' });
    if (query.data.queue !== undefined && !ops.knows(query.data.queue)) return reply.code(404).send({ error: 'unknown_queue' });
    return { deadLetters: await ops.list(query.data.queue) };
  });

  app.post('/dead-letters/replay', async (req, reply) => {
    const operator = operatorOf(req.headers);
    if (!operator) return reply.code(400).send(needOperator);
    const query = queueQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_query' });
    if (query.data.queue !== undefined && !ops.knows(query.data.queue)) return reply.code(404).send({ error: 'unknown_queue' });
    return ops.replayAll(operator, query.data.queue);
  });

  app.post('/dead-letters/:queue/:id/replay', async (req, reply) => {
    const operator = operatorOf(req.headers);
    if (!operator) return reply.code(400).send(needOperator);
    const params = itemParams.safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'invalid_params' });
    if (!ops.knows(params.data.queue)) return reply.code(404).send({ error: 'unknown_queue' });
    const outcome = await ops.replay(params.data.queue, params.data.id, operator);
    if (!outcome) return reply.code(404).send({ error: 'dead_letter_not_found' });
    const body = { replayed: outcome.outcome === 'replayed' ? 1 : 0, refused: outcome.outcome === 'refused' ? 1 : 0, results: [outcome] };
    return reply.code(outcome.outcome === 'replayed' ? 200 : 409).send(body);
  });

  app.delete('/dead-letters/:queue/:id', async (req, reply) => {
    const operator = operatorOf(req.headers);
    if (!operator) return reply.code(400).send(needOperator);
    const params = itemParams.safeParse(req.params);
    if (!params.success) return reply.code(400).send({ error: 'invalid_params' });
    if (!(await ops.discard(params.data.queue, params.data.id, operator))) return reply.code(404).send({ error: 'dead_letter_not_found' });
    return reply.code(204).send();
  });

  app.get('/stats', async () => ops.stats());

  app.get('/audit', async (req, reply) => {
    const query = limitQuery.safeParse(req.query);
    if (!query.success) return reply.code(400).send({ error: 'invalid_query' });
    return { entries: await ops.audit(query.data.limit) };
  });

  return app;
}

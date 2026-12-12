import {
  ANONYMOUS_CUSTOMER_ID,
  placeOrderRequestSchema,
  type EventEnvelope,
  type HealthResponse,
  type OrderEventsResponse,
  type PlaceOrderResponse,
} from '@dop/contracts';
import Fastify from 'fastify';
import { z } from 'zod';
import { DomainError } from './domain/order';
import { IdempotencyKeyReusedError, type PlaceOrderUseCase } from './place-order';

export interface AppOptions {
  serviceName: string;
  placeOrder?: PlaceOrderUseCase;
  /** Reads the raw event stream of an order; enables the admin audit endpoint. */
  readEvents?: (orderId: string) => Promise<EventEnvelope[]>;
}

const idParam = z.object({ id: z.uuid() });

export function buildApp({ serviceName, placeOrder, readEvents }: AppOptions) {
  const app = Fastify({ logger: false });

  app.get('/health', async (): Promise<HealthResponse> => ({ status: 'ok', service: serviceName }));

  if (placeOrder) {
    app.post('/orders', async (req, reply): Promise<PlaceOrderResponse | void> => {
      const key = req.headers['idempotency-key'];
      if (typeof key !== 'string' || key.trim() === '') {
        return reply.code(400).send({ error: 'idempotency_key_required', message: 'Send an Idempotency-Key header' });
      }
      const parsed = placeOrderRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
      }
      const customer = req.headers['x-customer-id'];
      const customerId = typeof customer === 'string' && customer.trim() !== '' ? customer.trim() : ANONYMOUS_CUSTOMER_ID;

      try {
        const { orderId } = await placeOrder({ idempotencyKey: key.trim(), customerId, ...parsed.data });
        return reply.code(202).send({ orderId });
      } catch (err) {
        if (err instanceof IdempotencyKeyReusedError) {
          return reply.code(422).send({ error: 'idempotency_key_reused', message: err.message });
        }
        if (err instanceof DomainError) return reply.code(422).send({ error: err.code, message: err.message });
        throw err;
      }
    });
  }

  if (readEvents) {
    app.get('/admin/orders/:id/events', async (req, reply): Promise<OrderEventsResponse | void> => {
      const params = idParam.safeParse(req.params);
      if (!params.success) return reply.code(400).send({ error: 'invalid_order_id' });
      const events = await readEvents(params.data.id);
      if (events.length === 0) return reply.code(404).send({ error: 'not_found', message: 'No such order' });
      return { orderId: params.data.id, events };
    });
  }

  return app;
}

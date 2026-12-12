import {
  ANONYMOUS_CUSTOMER_ID,
  cancelOrderRequestSchema,
  placeOrderRequestSchema,
  type EventEnvelope,
  type CancelOrderResponse,
  type HealthResponse,
  type OrderEventsResponse,
  type PlaceOrderResponse,
} from '@dop/contracts';
import { registerDocs } from '@dop/docs';
import Fastify from 'fastify';
import { z } from 'zod';
import type { CancelOrderUseCase } from './cancel-order';
import { DomainError } from './domain/order';
import { ConcurrencyError } from './eventstore';
import { IdempotencyKeyReusedError, type PlaceOrderUseCase } from './place-order';

export interface AppOptions {
  serviceName: string;
  placeOrder?: PlaceOrderUseCase;
  cancelOrder?: CancelOrderUseCase;
  /** Reads the raw event stream of an order; enables the admin audit endpoint. */
  readEvents?: (orderId: string) => Promise<EventEnvelope[]>;
}

const idParam = z.object({ id: z.uuid() });

/** The customer named in X-Customer-Id, if any. */
const customerIdFrom = (header: string | string[] | undefined) =>
  typeof header === 'string' && header.trim() !== '' ? header.trim() : undefined;

export function buildApp({ serviceName, placeOrder, cancelOrder, readEvents }: AppOptions) {
  const app = Fastify({ logger: false });
  registerDocs(app, 'order-service'); // first, so it sees every route below

  // A JSON request with no body (a cancel needs none) is an empty object, not a parse error.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body === '' ? {} : JSON.parse(body as string));
    } catch (err) {
      done(Object.assign(err as Error, { statusCode: 400 }), undefined);
    }
  });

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
      const customerId = customerIdFrom(req.headers['x-customer-id']) ?? ANONYMOUS_CUSTOMER_ID;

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

  if (cancelOrder) {
    app.post('/orders/:id/cancel', async (req, reply): Promise<CancelOrderResponse | void> => {
      const params = idParam.safeParse(req.params);
      if (!params.success) return reply.code(400).send({ error: 'invalid_order_id' });
      const parsed = cancelOrderRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
      const customerId = customerIdFrom(req.headers['x-customer-id']);

      try {
        const { orderId } = await cancelOrder({ orderId: params.data.id, reason: parsed.data.reason, ...(customerId ? { customerId } : {}) });
        return reply.code(202).send({ orderId });
      } catch (err) {
        if (err instanceof DomainError) {
          const status = err.code === 'order_not_found' ? 404 : err.code === 'order_not_cancellable' ? 409 : 422;
          return reply.code(status).send({ error: err.code, message: err.message });
        }
        // The order kept changing under every attempt: nothing was recorded, so the caller can simply try again.
        if (err instanceof ConcurrencyError) {
          return reply.code(503).header('Retry-After', '1').send({ error: 'order_busy', message: 'The order changed while cancelling; try again' });
        }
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

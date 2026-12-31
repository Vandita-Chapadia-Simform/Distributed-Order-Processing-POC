import {
  auditResponseSchema,
  cancelOrderRequestSchema,
  cancelOrderResponseSchema,
  deadLettersResponseSchema,
  customerStatsSchema,
  emailsResponseSchema,
  emailStatusSchema,
  haltedHealthResponseSchema,
  healthResponseSchema,
  orderEmailsResponseSchema,
  orderEventsResponseSchema,
  orderPaymentsResponseSchema,
  orderSummarySchema,
  orderTimelineSchema,
  paymentsResponseSchema,
  paymentStatusSchema,
  placeOrderRequestSchema,
  placeOrderResponseSchema,
  readModelsResponseSchema,
  rebuildResponseSchema,
  replayResponseSchema,
  reservationResponseSchema,
  statsResponseSchema,
  stockLevelSchema,
  stockResponseSchema,
  stuckHealthResponseSchema,
} from '@dop/contracts';
import { z } from 'zod';

export const SERVICES = ['order-service', 'projector-service', 'inventory-service', 'payment-service', 'notification-service', 'ops-api'] as const;
export type ServiceName = (typeof SERVICES)[number];

type Json = Record<string, unknown>;

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: { title: string; version: string; description: string };
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, Json> };
}

/** The JSON Schema of a Zod schema, as OpenAPI 3.1 (which is JSON Schema 2020-12) wants it. `input` is what a client may send. */
function schemaOf(schema: z.ZodType, io: 'input' | 'output' = 'output'): Json {
  const out = z.toJSONSchema(schema, { io, unrepresentable: 'any' }) as Json;
  delete out.$schema;
  return out;
}

const json = (schema: z.ZodType | Json) => ({ 'application/json': { schema: schema instanceof z.ZodType ? schemaOf(schema) : schema } });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const reply = (description: string, schema?: z.ZodType | Json) => (schema ? { description, content: json(schema) } : { description });

const errorBody = ref('Error');
const error = (description: string) => reply(description, errorBody);

const idPath = (what: string) => ({ name: 'id', in: 'path', required: true, description: what, schema: { type: 'string', format: 'uuid' } });
const header = (name: string, description: string, required: boolean) => ({ name, in: 'header', required, description, schema: { type: 'string', minLength: 1 } });
const customerHeader = header('X-Customer-Id', 'Who is asking. There is no authentication in this POC: the header is trusted. Defaults to "anonymous" when placing an order.', false);
const operatorHeader = header('X-Operator-Id', 'The Operator making the change; recorded in the audit log. Required.', true);
const queueQuery = { name: 'queue', in: 'query', required: false, description: 'Only this queue: a RabbitMQ DLQ such as inventory.commands.dlq, or a BullMQ queue such as send-email.', schema: { type: 'string' } };

const healthOperation = {
  summary: 'Health check',
  description: 'Answers 200 while the process is up.',
  tags: ['health'],
  responses: { '200': reply('The service is up', healthResponseSchema) },
};

const orderPaths = {
  '/orders': {
    post: {
      summary: 'Place an order',
      description: 'Records OrderPlaced and answers before anything else happens: stock, payment and the result arrive asynchronously. Read the progress with GET /orders/{id} on projector-service. An order whose stock reservation is not answered within `RESERVATION_DEADLINE_MS`, or whose payment is not answered within `PAYMENT_DEADLINE_MS`, ends as Expired (Cancelled if it was cancelled meanwhile). Sending the same Idempotency-Key again returns the same order.',
      tags: ['orders'],
      parameters: [header('Idempotency-Key', 'Identifies this attempt: a retry with the same key and body places no second order.', true), customerHeader],
      requestBody: { required: true, content: { 'application/json': { schema: schemaOf(placeOrderRequestSchema, 'input') } } },
      responses: {
        '202': reply('Accepted: the order is placed and being processed', placeOrderResponseSchema),
        '400': error('No Idempotency-Key, or the body is not a valid order (`issues` lists what is wrong)'),
        '422': error('The Idempotency-Key was used with a different body, or the order breaks a rule'),
      },
    },
  },
  '/orders/{id}/cancel': {
    post: {
      summary: 'Cancel an order',
      description: 'Asks to cancel an order that is Placed, StockReserved or Paid. Stock is released and a payment refunded asynchronously. If the stock reservation is never answered, the order ends as Cancelled at the reservation deadline.',
      tags: ['orders'],
      parameters: [idPath('The order to cancel'), customerHeader],
      requestBody: { required: false, content: { 'application/json': { schema: schemaOf(cancelOrderRequestSchema, 'input') } } },
      responses: {
        '202': reply('Accepted: the cancellation is under way', cancelOrderResponseSchema),
        '400': error('The id is not a uuid, or the body is invalid'),
        '404': error('No such order'),
        '409': error('The order is past the point where it can be cancelled (`order_not_cancellable`)'),
        '422': error('The customer is not the one who placed the order, or another rule is broken'),
        '503': { ...error('The order kept changing while cancelling: nothing was recorded, retry'), headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'Seconds to wait' } } },
      },
    },
  },
  '/admin/orders/{id}/events': {
    get: {
      summary: 'Read the raw event stream of an order',
      description: 'The order as stored, one envelope per event, for audit. Prefer the timeline on projector-service for a readable history.',
      tags: ['admin'],
      parameters: [idPath('The order')],
      responses: {
        '200': reply('Every event of the order, oldest first', orderEventsResponseSchema),
        '400': error('The id is not a uuid'),
        '404': error('No such order'),
      },
    },
  },
};

const notVisible = { ...error('Not visible (yet): the read model may be catching up, so retry shortly'), headers: { 'Retry-After': { schema: { type: 'integer' }, description: 'Seconds to wait' } } };

const projectorHealth = {
  ...healthOperation,
  description: 'Answers 200 while the read models run, and 503 when one halted (a gap in a stream of versions: it needs an Operator, who can rebuild it) or is stuck on one event (`STREAM_STUCK_AFTER_MS`: it keeps retrying and recovers by itself).',
  responses: { '200': reply('The service and its read models are up', healthResponseSchema), '503': reply('A read model is halted or stuck; `reason` says which and why', z.union([haltedHealthResponseSchema, stuckHealthResponseSchema])) },
};

const notificationHealth = {
  ...healthOperation,
  description: 'Answers 200 while events are handled, and 503 when the consumer is stuck on one event (`STREAM_STUCK_AFTER_MS`): it keeps retrying and recovers by itself.',
  responses: { '200': reply('The service is up', healthResponseSchema), '503': reply('Stuck on one event; `reason` says which and why', stuckHealthResponseSchema) },
};

const healthOf: Partial<Record<ServiceName, Record<string, unknown>>> = { 'projector-service': projectorHealth, 'notification-service': notificationHealth };

const projectorPaths = {
  '/orders/{id}': {
    get: {
      summary: 'Read an order summary',
      description: 'The current state of an order, from the read model. Eventually consistent: just after placing an order it can answer 404. `stale: true` marks an order the read model stopped advancing, because it cannot read one of its events: this is its last good state.',
      tags: ['orders'],
      parameters: [idPath('The order')],
      responses: { '200': reply('The order summary', orderSummarySchema), '400': error('The id is not a uuid'), '404': notVisible },
    },
  },
  '/customers/{id}/stats': {
    get: {
      summary: 'Read what a customer has ordered',
      description: 'The second read model, built by its own consumer group (`analytics`) from the same Stream: how many orders a customer placed and for how much.',
      tags: ['customers'],
      parameters: [{ name: 'id', in: 'path', required: true, description: 'The customer id, as sent in X-Customer-Id', schema: { type: 'string' } }],
      responses: { '200': reply('The totals', customerStatsSchema), '404': error('No order of this customer has been seen') },
    },
  },
  '/admin/read-models': {
    get: {
      summary: 'List the read models',
      description: 'Each read model with its consumer group, whether it runs or halted, and how far behind the Stream it is. `caughtUp` is true when it has nothing left to read or acknowledge. `blockedOrders` counts the orders that wait behind a dead letter in it, `discardedOrders` those frozen because an Operator discarded one.',
      tags: ['admin'],
      responses: { '200': reply('The read models', readModelsResponseSchema) },
    },
  },
  '/admin/read-models/{name}/rebuild': {
    post: {
      summary: 'Rebuild a read model from the start of the Stream',
      description: 'Empties the read model and its checkpoint, rewinds its consumer group to the first entry and replays all history into it. Answers once it is emptied and rewound; reads see 404 (retry shortly) until the replay reaches them, and `GET /admin/read-models` says when it is caught up. It also recovers a halted read model. The Stream and the other read models are untouched.',
      tags: ['admin'],
      parameters: [{ name: 'name', in: 'path', required: true, description: 'summary or analytics', schema: { type: 'string', enum: ['summary', 'analytics'] } }],
      responses: { '202': reply('Emptied and rewound; replaying', rebuildResponseSchema), '404': error('No such read model (`unknown_read_model`)'), '409': error('It is already being rebuilt (`rebuild_in_progress`)') },
    },
  },
  '/orders/{id}/timeline': {
    get: {
      summary: 'Read the history of an order',
      description: 'What happened to the order, who did it and when, oldest first. `stale: true` means an event could not be read, and later ones are missing here.',
      tags: ['orders'],
      parameters: [idPath('The order')],
      responses: { '200': reply('The Order history', orderTimelineSchema), '400': error('The id is not a uuid'), '404': notVisible },
    },
  },
};

const limitQuery = (what: string) => ({ name: 'limit', in: 'query', required: false, description: `How many ${what}, 1 to 500`, schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } });
const statusQuery = (what: string, statuses: readonly string[]) => ({ name: 'status', in: 'query', required: false, description: `Only ${what} with this status`, schema: { type: 'string', enum: statuses } });

const inventoryPaths = {
  '/stock': {
    get: {
      summary: 'List stock levels',
      description: 'Every SKU with what is on hand, what is reserved, and what a new order can still reserve (`available`).',
      tags: ['stock'],
      responses: { '200': reply('The stock, by SKU', stockResponseSchema) },
    },
  },
  '/stock/{sku}': {
    get: {
      summary: 'Read the stock of one SKU',
      tags: ['stock'],
      parameters: [{ name: 'sku', in: 'path', required: true, description: 'The SKU, for example SKU-WIDGET', schema: { type: 'string' } }],
      responses: { '200': reply('The stock level', stockLevelSchema), '400': error('The SKU is empty'), '404': error('No such SKU') },
    },
  },
  '/orders/{id}/reservation': {
    get: {
      summary: 'Read the Reservation of an order',
      description: 'The stock set aside for the order, and whether it is still reserved, committed or released.',
      tags: ['orders'],
      parameters: [idPath('The order')],
      responses: { '200': reply('The Reservation', reservationResponseSchema), '400': error('The id is not a uuid'), '404': error('No Reservation: the order is unknown, not reserved yet, or was out of stock') },
    },
  },
};

const paymentPaths = {
  '/payments': {
    get: {
      summary: 'List payments',
      description: 'The latest charges and Refunds, newest first. `pending` is a charge the provider has not answered yet.',
      tags: ['payments'],
      parameters: [statusQuery('payments', paymentStatusSchema.options), limitQuery('payments')],
      responses: { '200': reply('The payments', paymentsResponseSchema), '400': error('Unknown status or invalid limit (`issues` lists what is wrong)') },
    },
  },
  '/orders/{id}/payments': {
    get: {
      summary: 'Read the payments of an order',
      description: 'The charge of the order, then its Refund if it had one.',
      tags: ['orders'],
      parameters: [idPath('The order')],
      responses: { '200': reply('The payments, oldest first', orderPaymentsResponseSchema), '400': error('The id is not a uuid'), '404': error('No payment: the order is unknown, or was not charged (yet)') },
    },
  },
};

const notificationPaths = {
  '/emails': {
    get: {
      summary: 'List emails',
      description: 'The latest emails and how sending each went, newest first. `skipped` means the customer was not known. Replay a failed one through ops-api.',
      tags: ['emails'],
      parameters: [statusQuery('emails', emailStatusSchema.options), limitQuery('emails')],
      responses: { '200': reply('The emails', emailsResponseSchema), '400': error('Unknown status or invalid limit (`issues` lists what is wrong)') },
    },
  },
  '/orders/{id}/emails': {
    get: {
      summary: 'Read the emails of an order',
      description: 'An order gets its email when it ends, so until then the list is empty.',
      tags: ['orders'],
      parameters: [idPath('The order')],
      responses: { '200': reply('The emails, oldest first', orderEmailsResponseSchema), '400': error('The id is not a uuid'), '404': error('This service has not seen the order (yet)') },
    },
  },
};

const itemPath = [
  { name: 'queue', in: 'path', required: true, description: 'The DLQ (for example inventory.commands.dlq) or BullMQ queue (payment-deadline, reservation-deadline, send-email) the dead letter is in', schema: { type: 'string' } },
  { name: 'id', in: 'path', required: true, description: 'The id from the listing: a message id, or a BullMQ job id', schema: { type: 'string' } },
];

const opsPaths = {
  '/dead-letters': {
    get: {
      summary: 'List dead letters',
      description: 'Every message in a RabbitMQ *.dlq, every failed BullMQ job and every Stream event a consumer could not read (`orders.events.<group>.dlq`): id, routing key, attempts, failure reason, payload and replay count. Looking takes nothing off a queue. At most 500 per queue are shown.',
      tags: ['dead letters'],
      parameters: [queueQuery],
      responses: { '200': reply('The dead letters', deadLettersResponseSchema), '400': error('Invalid query'), '404': error('Unknown queue (`unknown_queue`)') },
    },
  },
  '/dead-letters/replay': {
    post: {
      summary: 'Replay all dead letters',
      description: 'Replays every dead letter, or those of one queue. Messages go back to their original queue, failed jobs are retried through BullMQ, Stream events are handed to the consumer that failed on them. `replayed` means handed over: one that fails again comes back with a higher count. One that was already replayed 5 times is refused and stays where it is.',
      tags: ['dead letters'],
      parameters: [operatorHeader, queueQuery],
      responses: { '200': reply('What was replayed and what was refused, one result per dead letter', replayResponseSchema), '400': error('No operator, or invalid query'), '404': error('Unknown queue (`unknown_queue`)') },
    },
  },
  '/dead-letters/{queue}/{id}/replay': {
    post: {
      summary: 'Replay one dead letter',
      description: 'Sends one dead letter back to be processed again, with its replay count one higher. The 6th replay is refused.',
      tags: ['dead letters'],
      parameters: [...itemPath, operatorHeader],
      responses: {
        '200': reply('Replayed', replayResponseSchema),
        '400': error('No operator (`operator_required`)'),
        '404': error('Unknown queue (`unknown_queue`), or no such dead letter (`dead_letter_not_found`)'),
        '409': reply('Refused: already replayed 5 times. It stays where it is; discard it or fix it by hand', replayResponseSchema),
      },
    },
  },
  '/dead-letters/{queue}/{id}': {
    delete: {
      summary: 'Discard one dead letter',
      description: 'Removes it for good and records the operator in the audit log. Discarding a Stream event freezes its order in a read model (`stale: true`) until a rebuild; notification-service carries on with the later events.',
      tags: ['dead letters'],
      parameters: [...itemPath, operatorHeader],
      responses: { '204': reply('Discarded'), '400': error('No operator (`operator_required`)'), '404': error('No such dead letter (`dead_letter_not_found`)') },
    },
  },
  '/stats': {
    get: {
      summary: 'Queue depths and failure counts',
      description: 'Depth and consumers of every RabbitMQ work, retry and dead letter queue; waiting, active, delayed, completed and failed counts of the BullMQ queues; backlog and dead letters of the Stream consumer groups; and how many dead letters there are in all.',
      tags: ['stats'],
      responses: { '200': reply('The stats', statsResponseSchema) },
    },
  },
  '/audit': {
    get: {
      summary: 'Read the audit log',
      description: 'What Operators replayed or discarded, newest first.',
      tags: ['stats'],
      parameters: [{ name: 'limit', in: 'query', required: false, description: 'How many entries, 1 to 500', schema: { type: 'integer', minimum: 1, maximum: 500, default: 100 } }],
      responses: { '200': reply('The audit entries', auditResponseSchema), '400': error('Invalid limit') },
    },
  },
};

const pathsOf: Record<ServiceName, Record<string, Record<string, unknown>>> = {
  'order-service': orderPaths,
  'projector-service': projectorPaths,
  'inventory-service': inventoryPaths,
  'payment-service': paymentPaths,
  'notification-service': notificationPaths,
  'ops-api': opsPaths,
};

const descriptions: Record<ServiceName, string> = {
  'order-service': 'Command side: places and cancels orders, and shows their raw events. Writes events; every effect after that is asynchronous.',
  'projector-service': 'Query side: read models built from the order events (summary and timeline).',
  'inventory-service': 'Reserves and releases stock from RabbitMQ commands. Over HTTP it only shows stock levels and Reservations.',
  'payment-service': 'Mock payment provider driven by RabbitMQ commands. Over HTTP it only shows charges and Refunds.',
  'notification-service': 'Sends emails from a BullMQ queue. Over HTTP it only shows what was sent and what was not.',
  'ops-api': 'Operator surface for dead letters: inspect, replay and discard RabbitMQ DLQ messages and failed BullMQ jobs. No database; changes are audit-logged against X-Operator-Id.',
};

const errorSchema: Json = {
  type: 'object',
  required: ['error'],
  properties: {
    error: { type: 'string', description: 'A stable code such as invalid_request or order_not_found' },
    message: { type: 'string' },
    issues: { type: 'array', items: {}, description: 'Validation issues, when the request body is invalid' },
  },
};

/** The OpenAPI 3.1 document of one service, built from the contract schemas so it cannot drift from them. */
export function documentFor(service: ServiceName): OpenApiDocument {
  return {
    openapi: '3.1.0',
    info: { title: `${service} (Distributed Order Processing POC)`, version: '0.0.0', description: descriptions[service] },
    paths: { '/health': { get: healthOf[service] ?? healthOperation }, ...pathsOf[service] },
    components: { schemas: { Error: errorSchema } },
  };
}

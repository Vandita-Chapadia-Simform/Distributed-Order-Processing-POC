import { randomUUID } from 'node:crypto';
import { EVENT_SCHEMA_VERSION, ORDER_EVENTS_STREAM, type Actor, type EventEnvelope } from '@dop/contracts';
import { isUniqueViolation, type PoolClient, type Queryable } from '@dop/db';
import { enqueue } from '@dop/outbox';

export class ConcurrencyError extends Error {
  constructor(streamId: string, expectedVersion: number) {
    super(`Stream ${streamId} is not at expected version ${expectedVersion}`);
    this.name = 'ConcurrencyError';
  }
}

export interface EventDraft {
  type: string;
  payload: unknown;
}

export interface AppendOptions {
  streamId: string;
  /** The version the caller decided against; 0 for a new stream. */
  expectedVersion: number;
  events: EventDraft[];
  actor: Actor;
  correlationId: string;
  causationId: string | null;
  now?: () => Date;
  newId?: () => string;
}

/**
 * Append events to a stream in the caller's transaction, together with one outbox row per
 * event for the Redis Stream. Optimistic concurrency: the stream must be exactly at
 * `expectedVersion`; the unique (stream_id, version) key is the backstop for races.
 */
export async function appendEvents(client: PoolClient, opts: AppendOptions): Promise<EventEnvelope[]> {
  const { streamId, expectedVersion, events, actor, correlationId, causationId, now = () => new Date(), newId = randomUUID } = opts;

  const head = await client.query<{ version: number }>(
    'SELECT coalesce(max(version), 0) AS version FROM events WHERE stream_id = $1',
    [streamId],
  );
  if (head.rows[0]!.version !== expectedVersion) throw new ConcurrencyError(streamId, expectedVersion);

  const written: EventEnvelope[] = [];
  try {
    for (const [i, draft] of events.entries()) {
      const envelope: EventEnvelope = {
        eventId: newId(),
        schemaVersion: EVENT_SCHEMA_VERSION,
        type: draft.type,
        streamId,
        version: expectedVersion + i + 1,
        occurredAt: now().toISOString(),
        correlationId,
        causationId,
        actor,
        payload: draft.payload,
      };
      await client.query(
        `INSERT INTO events (stream_id, version, event_id, type, schema_version, occurred_at, correlation_id, causation_id, actor, payload)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          envelope.streamId,
          envelope.version,
          envelope.eventId,
          envelope.type,
          envelope.schemaVersion,
          envelope.occurredAt,
          envelope.correlationId,
          envelope.causationId,
          JSON.stringify(envelope.actor),
          JSON.stringify(envelope.payload),
        ],
      );
      written.push(envelope);
    }
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConcurrencyError(streamId, expectedVersion);
    throw err;
  }

  await enqueue(
    client,
    written.map((e) => ({ destination: 'stream', routingKey: ORDER_EVENTS_STREAM, message: e })),
  );
  return written;
}

interface EventRow {
  stream_id: string;
  version: number;
  event_id: string;
  type: string;
  schema_version: number;
  occurred_at: Date;
  correlation_id: string;
  causation_id: string | null;
  actor: Actor;
  payload: unknown;
}

/** Reads the raw event stream of an order, oldest first. */
export type ReadEvents = (orderId: string) => Promise<EventEnvelope[]>;

export async function readStream(db: Queryable, streamId: string): Promise<EventEnvelope[]> {
  const { rows } = await db.query<EventRow>('SELECT * FROM events WHERE stream_id = $1 ORDER BY version', [streamId]);
  return rows.map((r) => ({
    eventId: r.event_id,
    schemaVersion: r.schema_version,
    type: r.type,
    streamId: r.stream_id,
    version: r.version,
    occurredAt: r.occurred_at.toISOString(),
    correlationId: r.correlation_id,
    causationId: r.causation_id,
    actor: r.actor,
    payload: r.payload,
  }));
}

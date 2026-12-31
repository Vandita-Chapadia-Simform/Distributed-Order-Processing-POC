import { EVENT_SCHEMA_VERSION, eventEnvelopeSchema, type EventEnvelope } from '@dop/contracts';

/**
 * A handler throws this for an event it will never be able to read, however often it tries: the entry becomes a
 * Dead letter. Any other error is retried in place.
 */
export class UnreadableEvent extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'UnreadableEvent';
  }
}

/** What reading needs from a Zod schema, without depending on Zod. */
interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
}

function read<T>(schema: Schema<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new UnreadableEvent(`invalid ${what}: ${result.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}`);
}

/** The envelope of a Domain event off the Stream; throws `UnreadableEvent` for a bad one or an unsupported `schemaVersion`. */
export function readEvent(raw: unknown): EventEnvelope {
  const version = typeof raw === 'object' && raw !== null ? (raw as { schemaVersion?: unknown }).schemaVersion : undefined;
  if (typeof version === 'number' && version !== EVENT_SCHEMA_VERSION) throw new UnreadableEvent(`unsupported schemaVersion ${version}`);
  return read(eventEnvelopeSchema, raw, 'event');
}

/** An event through the full schema of its type, payload included; throws `UnreadableEvent` when it does not fit. */
export function readTyped<T>(schema: Schema<T>, event: EventEnvelope): T {
  return read(schema, event, `${event.type} event`);
}

/** The payload of an event through the schema of its type; throws `UnreadableEvent` when it does not fit. */
export function readPayload<T>(schema: Schema<T>, event: EventEnvelope): T {
  return read(schema, event.payload, `${event.type} payload`);
}

import type { Redis } from 'ioredis';

export interface StreamEvent {
  eventId: string;
  type: string;
  streamId: string;
  version: number;
}

/** Append a Domain event to a Redis Stream. The full envelope travels in the `data` field. */
export async function publishEvent(redis: Redis, stream: string, event: StreamEvent): Promise<string> {
  const id = await redis.xadd(
    stream,
    '*',
    'eventId', event.eventId,
    'type', event.type,
    'streamId', event.streamId,
    'version', String(event.version),
    'data', JSON.stringify(event),
  );
  return id as string;
}

/** Create a consumer group (and the stream) if missing. `from = '0'` replays history. */
export async function ensureGroup(redis: Redis, stream: string, group: string, from = '0'): Promise<void> {
  try {
    await redis.xgroup('CREATE', stream, group, from, 'MKSTREAM');
  } catch (err) {
    if (!String((err as Error).message).includes('BUSYGROUP')) throw err;
  }
}

/** A handler throws this to stop the consumer (for example on a gap that needs an operator). */
export class HaltConsumer extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HaltConsumer';
  }
}

export interface ConsumeOptions<E> {
  /** A connection dedicated to this consumer: blocking reads hold it. */
  redis: Redis;
  stream: string;
  group: string;
  consumer: string;
  handler: (event: E, entryId: string) => Promise<void>;
  signal?: AbortSignal;
  blockMs?: number;
  count?: number;
  retryDelayMs?: number;
  onError?: (err: unknown) => void;
}

/** Resolves after `ms`, or as soon as the signal aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

type Entries = [string, [string, string[]][]][] | null;

/**
 * Read a group's entries and acknowledge each after its handler succeeds (at-least-once).
 * Entries left pending by a failure or a crash are retried first. Resolves when the signal
 * aborts; rejects when a handler throws HaltConsumer.
 */
export async function consume<E>(opts: ConsumeOptions<E>): Promise<void> {
  const { redis, stream, group, consumer, handler, signal, blockMs = 1000, count = 10, retryDelayMs = 1000, onError = () => undefined } = opts;
  let readPending = true;

  while (!signal?.aborted) {
    const args: (string | number)[] = ['GROUP', group, consumer, 'COUNT', count];
    if (!readPending) args.push('BLOCK', blockMs);
    args.push('STREAMS', stream, readPending ? '0' : '>');
    const res = (await (redis.xreadgroup as (...a: (string | number)[]) => Promise<Entries>)(...args).catch((err: unknown) => {
      if (signal?.aborted) return null;
      throw err;
    })) as Entries;

    const entries = res?.[0]?.[1] ?? [];
    if (readPending && entries.length === 0) {
      readPending = false;
      continue;
    }

    for (const [entryId, fields] of entries) {
      const idx = fields.indexOf('data');
      try {
        const event = JSON.parse(fields[idx + 1] as string) as E;
        await handler(event, entryId);
        await redis.xack(stream, group, entryId);
      } catch (err) {
        if (err instanceof HaltConsumer) throw err;
        onError(err);
        readPending = true; // retry this entry from the pending list
        await sleep(retryDelayMs, signal);
        break;
      }
    }
  }
}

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

/**
 * Rewind a group to `from`, forgetting what it had read and anything left pending (a pending entry of a version
 * the rebuilt read model has not reached would look like a gap). The stream and the other groups are untouched.
 * Stop the group's consumers first: a consumer reading a destroyed group fails.
 */
export async function resetGroup(redis: Redis, stream: string, group: string, from = '0'): Promise<void> {
  await redis.xgroup('DESTROY', stream, group);
  await redis.xgroup('CREATE', stream, group, from, 'MKSTREAM');
}

export interface GroupBacklog {
  /** Entries the group has not been given yet. */
  lag: number;
  /** Entries it was given and has not acknowledged. */
  pending: number;
}

/** How far behind a group is: caught up means `{ lag: 0, pending: 0 }`. A group that does not exist owes nothing. */
export async function groupBacklog(redis: Redis, stream: string, group: string): Promise<GroupBacklog> {
  let groups: unknown[][];
  try {
    groups = (await redis.xinfo('GROUPS', stream)) as unknown[][];
  } catch (err) {
    if (String((err as Error).message).includes('no such key')) return { lag: 0, pending: 0 };
    throw err;
  }
  const info = groups.map((flat) => Object.fromEntries(Array.from({ length: flat.length / 2 }, (_, i) => [String(flat[i * 2]), flat[i * 2 + 1]]))).find((g) => g.name === group);
  if (!info) return { lag: 0, pending: 0 };
  // Redis cannot say how far behind a group is after entries were deleted from the stream (lag is null): count them.
  const lag = info.lag === null ? (await redis.xrange(stream, `(${String(info['last-delivered-id'])}`, '+')).length : Number(info.lag);
  return { lag, pending: Number(info.pending) };
}

/** A handler throws this to stop the consumer (for example on a gap that needs an operator). */
export class HaltConsumer extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HaltConsumer';
  }
}

/** How long a consumer may work on one entry before it counts as stuck. */
export const DEFAULT_STUCK_AFTER_MS = 30_000;

/** Follows which entry a consumer is on, so a health check can tell when it is getting nowhere. */
export interface Progress {
  started(entryId: string): void;
  failed(err: unknown): void;
  succeeded(): void;
  /** Which entry the consumer is stuck on and why; undefined while it is moving or has nothing to read. */
  stuck(): string | undefined;
}

/** What went wrong, in words: a refused connection to `localhost` is an AggregateError with a code and no message. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  return err.message || (err as { code?: string }).code || err.name;
}

/**
 * Stuck means one entry has been in hand for longer than `stuckAfterMs`, counted from its first attempt: retried
 * and failing, or held by a handler that never answers.
 */
export function watchProgress(stuckAfterMs = DEFAULT_STUCK_AFTER_MS): Progress {
  let current: { entryId: string; since: number; reason: string } | undefined;
  return {
    started(entryId) {
      if (current?.entryId !== entryId) current = { entryId, since: Date.now(), reason: 'no answer yet' };
    },
    failed(err) {
      if (current) current.reason = describeError(err);
    },
    succeeded() {
      current = undefined;
    },
    stuck() {
      if (!current) return undefined;
      const ms = Date.now() - current.since;
      return ms > stuckAfterMs ? `stuck on entry ${current.entryId} for ${Math.round(ms / 1000)}s: ${current.reason}` : undefined;
    },
  };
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
  /** Told which entry is in hand; read it from a health check. */
  progress?: Progress;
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
  const { redis, stream, group, consumer, handler, signal, blockMs = 1000, count = 10, retryDelayMs = 1000, onError = () => undefined, progress } = opts;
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
      progress?.started(entryId);
      try {
        const event = JSON.parse(fields[idx + 1] as string) as E;
        await handler(event, entryId);
        await redis.xack(stream, group, entryId);
        progress?.succeeded();
      } catch (err) {
        if (err instanceof HaltConsumer) throw err;
        progress?.failed(err);
        onError(err);
        readPending = true; // retry this entry from the pending list
        await sleep(retryDelayMs, signal);
        break;
      }
    }
  }
}

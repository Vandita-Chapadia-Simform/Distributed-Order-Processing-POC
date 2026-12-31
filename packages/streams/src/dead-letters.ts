import type { ChainableCommander, Redis } from 'ioredis';

/** One consumer group of a Stream: Dead letters belong to the group that failed. */
export interface GroupRef {
  stream: string;
  group: string;
}

/** A Stream entry one group could not read, with what an Operator needs to understand it. */
export interface StreamDeadLetter {
  /** The id of the Stream entry. */
  id: string;
  /** The Order it belongs to; null when the entry does not say. */
  streamId: string | null;
  type: string | null;
  attempts: number;
  failureReason: string;
  failedAt: string;
  failedService: string;
  /** The body as it is in the Stream, readable or not. */
  data: string;
}

/** The name a group's Dead letters go by, as a RabbitMQ queue has its `<queue>.dlq`. */
export const deadLetterStoreName = ({ stream, group }: GroupRef) => `${stream}.${group}.dlq`;

/**
 * A group's state in Redis: its Dead letters by entry id, the Dead letter each Blocked Order waits behind, and per
 * Blocked Order the ids of the entries that wait, in version order.
 */
const keysOf = (ref: GroupRef) => {
  const name = deadLetterStoreName(ref);
  return { letters: name, blocked: `${name}:blocked`, waiting: (streamId: string) => `${name}:waiting:${streamId}` };
};

/** Run queued commands as one transaction; throws if any of them failed. */
export async function execAll(multi: ChainableCommander): Promise<void> {
  const results = await multi.exec();
  if (!results) throw new Error('Redis transaction was aborted');
  for (const [err] of results) if (err) throw err;
}

/** The Dead letters of a group, oldest entry first. */
export async function listDeadLetters(redis: Redis, ref: GroupRef, limit = 500): Promise<StreamDeadLetter[]> {
  const all = (await redis.hvals(keysOf(ref).letters)).map((json) => JSON.parse(json) as StreamDeadLetter);
  return all.sort((a, b) => compareIds(a.id, b.id)).slice(0, limit);
}

export function countDeadLetters(redis: Redis, ref: GroupRef): Promise<number> {
  return redis.hlen(keysOf(ref).letters);
}

/** Stream ids are `<ms>-<seq>`, both numbers: they do not sort as text. */
function compareIds(a: string, b: string): number {
  const [aMs = 0, aSeq = 0] = a.split('-').map(Number);
  const [bMs = 0, bSeq = 0] = b.split('-').map(Number);
  return aMs - bMs || aSeq - bSeq;
}

/** Queue the removal of everything kept for a group. Its consumer must be stopped. */
export async function clearDeadLetters(redis: Redis, ref: GroupRef, multi: ChainableCommander): Promise<void> {
  const keys = keysOf(ref);
  const blocked = await redis.hkeys(keys.blocked);
  multi.del(keys.letters, keys.blocked, ...blocked.map(keys.waiting));
}

/** What the entry itself says it is, apart from its body: known even when the body cannot be read. */
export interface EntryInfo {
  id: string;
  streamId: string | null;
  version: number | null;
  type: string | null;
  data: string;
}

/** A group's Dead letters and Blocked Orders, as its one consumer keeps them. */
export interface DeadLetters {
  isBlocked(streamId: string): boolean;
  blockedCount(): number;
  /** Set the entry aside behind its Order's Dead letter, and acknowledge it. */
  wait(entry: EntryInfo & { streamId: string }): Promise<void>;
  /** Make the entry a Dead letter, block its Order if it names one, and acknowledge it. */
  add(entry: EntryInfo, failure: { reason: string; attempts: number }): Promise<void>;
}

/**
 * Load a group's state for its consumer. The group has one consumer, the only writer, so which Orders are blocked is
 * kept in memory: a health check or a read can ask without waiting for the connection, which blocking reads hold.
 * Each change is one Redis transaction with the acknowledgement of its entry, so a crash leaves both or neither.
 */
export async function openDeadLetters({ redis, service, ...ref }: GroupRef & { redis: Redis; service: string }): Promise<DeadLetters> {
  const keys = keysOf(ref);
  const blocked = new Set(await redis.hkeys(keys.blocked));
  return {
    isBlocked: (streamId) => blocked.has(streamId),
    blockedCount: () => blocked.size,
    async wait(entry) {
      await execAll(redis.multi().zadd(keys.waiting(entry.streamId), entry.version ?? 0, entry.id).xack(ref.stream, ref.group, entry.id));
    },
    async add(entry, { reason, attempts }) {
      const { id, streamId, version, type, data } = entry;
      // Without a version the entry cannot be placed in its Order's history, so there is no Order to hold back.
      const order = version === null ? null : streamId;
      const letter: StreamDeadLetter = { id, streamId: order, type, attempts, failureReason: reason, failedAt: new Date().toISOString(), failedService: service, data };
      const multi = redis.multi().hset(keys.letters, id, JSON.stringify(letter));
      if (order !== null) multi.hset(keys.blocked, order, id);
      await execAll(multi.xack(ref.stream, ref.group, id));
      if (order !== null) blocked.add(order);
    },
  };
}

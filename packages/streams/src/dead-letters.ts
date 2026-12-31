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
 * Blocked Order the ids of the entries that wait, in version order. `replays` counts Replays by entry id and outlives a
 * reset of the group; `requests` is what Operators asked for and the consumer has not done yet, oldest first,
 * each as `<action>:<Dead letter>`. `discarded` names the Orders frozen by a Discard, with the entry given up.
 */
const keysOf = (ref: GroupRef) => {
  const name = deadLetterStoreName(ref);
  return { letters: name, blocked: `${name}:blocked`, discarded: `${name}:discarded`, replays: `${name}:replays`, requests: `${name}:requests`, waiting: (streamId: string) => `${name}:waiting:${streamId}` };
};

/** Run queued commands as one transaction; throws if any of them failed. */
export async function execAll(multi: ChainableCommander): Promise<void> {
  const results = await multi.exec();
  if (!results) throw new Error('Redis transaction was aborted');
  for (const [err] of results) if (err) throw err;
}

/** The Dead letters of a group, oldest entry first, each with how many times it was replayed. */
export async function listDeadLetters(redis: Redis, ref: GroupRef, limit = 500): Promise<(StreamDeadLetter & { replayCount: number })[]> {
  const keys = keysOf(ref);
  const letters = (await redis.hvals(keys.letters)).map((json) => JSON.parse(json) as StreamDeadLetter);
  const shown = letters.sort((a, b) => compareIds(a.id, b.id)).slice(0, limit);
  const counts = shown.length > 0 ? await redis.hmget(keys.replays, ...shown.map((d) => d.id)) : [];
  return shown.map((d, i) => ({ ...d, replayCount: Number(counts[i] ?? 0) }));
}

/** One Dead letter, or undefined when the group has none by that id. */
export async function findDeadLetter(redis: Redis, ref: GroupRef, id: string): Promise<(StreamDeadLetter & { replayCount: number }) | undefined> {
  const keys = keysOf(ref);
  const json = await redis.hget(keys.letters, id);
  return json === null ? undefined : { ...(JSON.parse(json) as StreamDeadLetter), replayCount: Number((await redis.hget(keys.replays, id)) ?? 0) };
}

// One script, so that two Operators asking at once hand the Dead letter over once, and the limit holds.
const REQUEST_REPLAY = `
local letter = redis.call('HGET', KEYS[1], ARGV[1])
if not letter then return nil end
local count = tonumber(redis.call('HGET', KEYS[2], ARGV[1]) or '0')
if count >= tonumber(ARGV[2]) then return {0, count} end
redis.call('HINCRBY', KEYS[2], ARGV[1], 1)
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('RPUSH', KEYS[3], 'replay:' .. letter)
return {1, count + 1}`;

/**
 * Ask the group's consumer to handle a Dead letter again. It leaves the list at once and comes back if it fails again;
 * if the consumer is down, the request waits for it. Refused after `maxReplays`; undefined when there is no such one.
 */
export async function requestReplay(redis: Redis, ref: GroupRef, id: string, maxReplays: number): Promise<{ outcome: 'replayed' | 'refused'; replayCount: number } | undefined> {
  const keys = keysOf(ref);
  const result = (await redis.eval(REQUEST_REPLAY, 3, keys.letters, keys.replays, keys.requests, id, maxReplays)) as [number, number] | null;
  return result ? { outcome: result[0] === 1 ? 'replayed' : 'refused', replayCount: result[1] } : undefined;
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

const REQUEST_DISCARD = `
local letter = redis.call('HGET', KEYS[1], ARGV[1])
if not letter then return 0 end
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('RPUSH', KEYS[2], 'discard:' .. letter)
return 1`;

/** Give a Dead letter up for good: it leaves the list, and the group's consumer settles its Order. False when there is no such one. */
export async function requestDiscard(redis: Redis, ref: GroupRef, id: string): Promise<boolean> {
  const keys = keysOf(ref);
  return (await redis.eval(REQUEST_DISCARD, 2, keys.letters, keys.requests, id)) === 1;
}

/** Queue the removal of everything kept for a group, except its replay counts. Its consumer must be stopped. */
export async function clearDeadLetters(redis: Redis, ref: GroupRef, multi: ChainableCommander): Promise<void> {
  const keys = keysOf(ref);
  const blocked = await redis.hkeys(keys.blocked);
  multi.del(keys.letters, keys.blocked, keys.discarded, keys.requests, ...blocked.map(keys.waiting));
}

/** What the entry itself says it is, apart from its body: known even when the body cannot be read. */
export interface EntryInfo {
  id: string;
  streamId: string | null;
  version: number | null;
  type: string | null;
  data: string;
}

/** What an Operator asked of the group's consumer. */
export interface OperatorRequest {
  action: 'replay' | 'discard';
  letter: StreamDeadLetter;
  entryIds: string[];
}

/** A group's Dead letters and Blocked Orders, as its one consumer keeps them. */
export interface DeadLetters {
  isBlocked(streamId: string): boolean;
  blockedCount(): number;
  /** Whether a Discard leaves the Order's later events to be handled, rather than freezing the Order. */
  readonly skipsDiscarded: boolean;
  /** Whether a Discard froze the Order: nothing of it is handled any more. */
  isFrozen(streamId: string): boolean;
  discardedCount(): number;
  /** Set the entry aside behind its Order's Dead letter, and acknowledge it. */
  wait(entry: EntryInfo & { streamId: string }): Promise<void>;
  /** Make the entry a Dead letter, block its Order if it names one, and acknowledge it. */
  add(entry: EntryInfo, failure: { reason: string; attempts: number }): Promise<void>;
  /** The oldest request not done: its Dead letter, and that entry and those waiting behind it, in order. */
  nextRequest(): Promise<OperatorRequest | undefined>;
  /** Carry out a Discard that freezes: freeze the Order, forget what waited, and drop the request. */
  discarded(letter: StreamDeadLetter): Promise<void>;
  /** Every entry of the request was handled: unblock the Order and drop the request. */
  replayed(letter: StreamDeadLetter): Promise<void>;
  /** One entry of the Replay cannot be read: it is the Order's Dead letter now. Those before it are done. */
  replayFailed(replay: OperatorRequest, failedId: string, reason: string): Promise<void>;
  /** An entry's own fields, read from the Stream again. */
  read(entryId: string): Promise<EntryInfo | undefined>;
}

/** What an entry's own fields say about it (`publishEvent` writes them beside the body). */
export function entryInfo(id: string, fields: string[]): EntryInfo {
  const field = (name: string) => {
    for (let i = 0; i < fields.length; i += 2) if (fields[i] === name) return fields[i + 1] || null;
    return null;
  };
  const version = Number(field('version'));
  return { id, streamId: field('streamId'), version: Number.isInteger(version) && version > 0 ? version : null, type: field('type'), data: field('data') ?? '' };
}

export interface OpenOptions extends GroupRef {
  redis: Redis;
  /** Recorded on each Dead letter. */
  service: string;
  /**
   * What a Discard does to the Order. `freeze` (the default) handles nothing more of it, for a consumer whose events
   * build on each other, like a read model. `skip` carries on with the later events, for one whose events stand alone.
   */
  afterDiscard?: 'freeze' | 'skip';
}

/**
 * Load a group's state for its consumer. The group has one consumer, the only writer, so which Orders are blocked is
 * kept in memory: a health check or a read can ask without waiting for the connection, which blocking reads hold.
 * Each change is one Redis transaction with the acknowledgement of its entry, so a crash leaves both or neither.
 */
export async function openDeadLetters({ redis, service, afterDiscard = 'freeze', ...ref }: OpenOptions): Promise<DeadLetters> {
  const keys = keysOf(ref);
  const blocked = new Set(await redis.hkeys(keys.blocked));
  const frozen = new Set(await redis.hkeys(keys.discarded));
  const read = async (entryId: string) => {
    const [found] = await redis.xrange(ref.stream, entryId, entryId);
    return found && entryInfo(entryId, found[1]);
  };
  return {
    read,
    skipsDiscarded: afterDiscard === 'skip',
    isBlocked: (streamId) => blocked.has(streamId),
    blockedCount: () => blocked.size,
    isFrozen: (streamId) => frozen.has(streamId),
    discardedCount: () => frozen.size,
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
    async nextRequest() {
      const json = await redis.lindex(keys.requests, 0);
      if (json === null || json === undefined) return undefined;
      const split = json.indexOf(':');
      const action = json.slice(0, split) as OperatorRequest['action'];
      const letter = JSON.parse(json.slice(split + 1)) as StreamDeadLetter;
      const waiting = letter.streamId === null ? [] : await redis.zrange(keys.waiting(letter.streamId), 0, -1);
      return { action, letter, entryIds: [letter.id, ...waiting] };
    },
    async discarded({ id, streamId }) {
      const multi = redis.multi().lpop(keys.requests);
      if (streamId !== null) multi.hset(keys.discarded, streamId, id).hdel(keys.blocked, streamId).del(keys.waiting(streamId));
      await execAll(multi);
      if (streamId !== null) {
        frozen.add(streamId);
        blocked.delete(streamId);
      }
    },
    async replayed({ id, streamId }) {
      const multi = redis.multi().lpop(keys.requests).hdel(keys.replays, id);
      if (streamId !== null) multi.hdel(keys.blocked, streamId).del(keys.waiting(streamId));
      await execAll(multi);
      if (streamId !== null) blocked.delete(streamId);
    },
    async replayFailed({ letter, entryIds }, failedId, reason) {
      const again = failedId === letter.id;
      const entry = again ? undefined : await read(failedId);
      const failed: StreamDeadLetter = {
        ...letter,
        id: failedId,
        type: again ? letter.type : (entry?.type ?? null),
        data: again ? letter.data : (entry?.data ?? ''),
        attempts: again ? letter.attempts + 1 : 1,
        failureReason: reason,
        failedAt: new Date().toISOString(),
        failedService: service,
      };
      const multi = redis.multi().lpop(keys.requests).hset(keys.letters, failedId, JSON.stringify(failed));
      if (letter.streamId !== null) {
        multi.hset(keys.blocked, letter.streamId, failedId);
        if (!again) multi.hdel(keys.replays, letter.id).zrem(keys.waiting(letter.streamId), ...entryIds.slice(1, entryIds.indexOf(failedId) + 1));
      }
      await execAll(multi);
    },
  };
}

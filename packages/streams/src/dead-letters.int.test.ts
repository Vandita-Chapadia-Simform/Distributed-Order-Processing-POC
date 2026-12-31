import { randomUUID } from 'node:crypto';
import { createTestRedis, waitFor, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consume, countDeadLetters, ensureGroup, groupBacklog, listDeadLetters, openDeadLetters, publishEvent, readEvent, requestDiscard, requestReplay, resetGroup, UnreadableEvent } from './index';

let rd: TestRedis;
beforeAll(() => {
  rd = createTestRedis();
});
afterAll(() => rd.drop());

const envelope = (streamId: string, version: number, over: object = {}) => ({
  eventId: randomUUID(),
  schemaVersion: 1,
  type: 'StockReserved',
  streamId,
  version,
  occurredAt: '2026-12-13T10:00:00.000Z',
  correlationId: 'c',
  causationId: null,
  actor: { kind: 'system', id: 'inventory-service' },
  payload: {},
  ...over,
});

/** A Stream of its own with one group, and a consumer that records what its handler was given as `<order>:<version>`. */
async function setup(name: string, before?: (key: string) => void) {
  const stream = `${rd.stream}.${name}`;
  const target = { stream, group: 'g' };
  await ensureGroup(rd.redis, stream, 'g');
  const seen: string[] = [];
  const errors: unknown[] = [];
  const start = async () => {
    const redis = rd.connect();
    const deadLetters = await openDeadLetters({ redis, ...target, service: 'test-service' });
    const abort = new AbortController();
    const done = consume<unknown>({
      redis,
      ...target,
      consumer: 'c1',
      deadLetters,
      signal: abort.signal,
      blockMs: 50,
      retryDelayMs: 20,
      onError: (e) => errors.push(e),
      handler: async (raw) => {
        const event = readEvent(raw);
        before?.(`${event.streamId}:${event.version}`);
        seen.push(`${event.streamId}:${event.version}`);
      },
    });
    return { deadLetters, stop: async () => (abort.abort(), done) };
  };
  return {
    stream,
    target,
    seen,
    errors,
    start,
    publish: (streamId: string, version: number, over?: object) => publishEvent(rd.redis, stream, envelope(streamId, version, over)),
    /** An entry as the relay writes it, but with a body of our choosing. */
    raw: (fields: Record<string, string>) => rd.redis.xadd(stream, '*', ...Object.entries(fields).flat()) as Promise<string>,
    idle: () => waitFor(async () => { const b = await groupBacklog(rd.redis, stream, 'g'); return b.lag === 0 && b.pending === 0; }),
    list: () => listDeadLetters(rd.redis, target),
  };
}

describe('an entry nobody can read', () => {
  it.each([
    ['malformed JSON', '{not json', /not JSON/],
    ['a bad envelope', JSON.stringify({ schemaVersion: 1, type: 'StockReserved' }), /invalid event/],
    ['a body that is not an object', '"hello"', /invalid event/],
    ['an unsupported schemaVersion', JSON.stringify(envelope('a', 2, { schemaVersion: 2 })), /unsupported schemaVersion 2/],
  ])('%s becomes one Dead letter with its context, and the entry is acknowledged', async (label, data, reason) => {
    const t = await setup(`bad-${label.replace(/\W/g, '')}`);
    const id = await t.raw({ eventId: 'e', type: 'StockReserved', streamId: 'a', version: '2', data });
    const c = await t.start();
    await t.idle();
    expect(await t.list()).toEqual([
      { id, streamId: 'a', type: 'StockReserved', attempts: 1, failureReason: expect.stringMatching(reason), failedAt: expect.any(String), failedService: 'test-service', data, replayCount: 0 },
    ]);
    expect(await countDeadLetters(rd.redis, t.target)).toBe(1);
    expect(t.errors[0]).toBeInstanceOf(UnreadableEvent);
    await c.stop();
  });

  it('blocks only its Order: the later events wait, unread by the handler, and others carry on', async () => {
    const t = await setup('blocks');
    await t.publish('a', 1);
    await t.publish('a', 2, { schemaVersion: 9 });
    await t.publish('a', 3);
    await t.publish('b', 1);
    await t.publish('a', 4, { schemaVersion: 9 }); // unreadable too, but not reached yet
    const c = await t.start();
    await t.idle();
    expect(t.seen).toEqual(['a:1', 'b:1']);
    expect(await t.list()).toHaveLength(1); // one at a time
    expect(c.deadLetters.isBlocked('a')).toBe(true);
    expect(c.deadLetters.isBlocked('b')).toBe(false);
    expect(c.deadLetters.blockedCount()).toBe(1);
    await c.stop();
  });

  it('still blocks after a restart', async () => {
    const t = await setup('restart');
    await t.publish('a', 1, { schemaVersion: 9 });
    const first = await t.start();
    await t.idle();
    await first.stop();
    await t.publish('a', 2);
    const second = await t.start();
    await t.idle();
    expect(second.deadLetters.isBlocked('a')).toBe(true);
    expect(t.seen).toEqual([]);
    await second.stop();
  });

  it('blocks nothing when its Order cannot be identified', async () => {
    const t = await setup('nobody');
    await t.raw({ data: '{not json' });
    await t.raw({ streamId: 'a', data: '{not json' }); // no version
    await t.publish('a', 1);
    const c = await t.start();
    await t.idle();
    expect((await t.list()).map((d) => d.streamId)).toEqual([null, null]);
    expect(c.deadLetters.blockedCount()).toBe(0);
    expect(t.seen).toEqual(['a:1']);
    await c.stop();
  });
});

describe('a failure that waiting can mend', () => {
  it('is retried in place and never becomes a Dead letter', async () => {
    let failures = 0;
    const t = await setup('transient', () => {
      if (++failures <= 5) throw new Error('database is down');
    });
    await t.publish('a', 1);
    await t.publish('b', 1);
    const c = await t.start();
    await t.idle();
    expect(t.seen).toEqual(['a:1', 'b:1']);
    expect(await t.list()).toEqual([]);
    await c.stop();
  });
});

describe('a Replay', () => {
  /** `bad` holds the `<order>:<version>` keys the handler cannot read, until a test takes them out. */
  const breakable = async (name: string, ...keys: string[]) => {
    const bad = new Set(keys);
    const t = await setup(name, (key) => {
      if (bad.has(key)) throw new UnreadableEvent(`cannot read ${key}`);
    });
    return { ...t, bad, replay: (id: string, max = 5) => requestReplay(rd.redis, t.target, id, max) };
  };

  it('handles the event, then those that waited, in order, and unblocks the Order', async () => {
    const t = await breakable('replay', 'a:2');
    for (const v of [1, 2, 3, 4]) await t.publish('a', v);
    const c = await t.start();
    await t.idle();
    const [letter] = await t.list();
    t.bad.clear();
    expect(await t.replay(letter!.id)).toEqual({ outcome: 'replayed', replayCount: 1 });
    await waitFor(async () => !c.deadLetters.isBlocked('a'));
    await t.publish('a', 5);
    await t.idle();
    expect(t.seen).toEqual(['a:1', 'a:2', 'a:3', 'a:4', 'a:5']);
    expect(await t.list()).toEqual([]);
    await c.stop();
  });

  it('that fails again brings the Dead letter back with its count one higher, and the Order stays blocked', async () => {
    const t = await breakable('again', 'a:1');
    await t.publish('a', 1);
    await t.publish('a', 2);
    const c = await t.start();
    await t.idle();
    const [letter] = await t.list();
    await t.replay(letter!.id);
    const [back] = await waitFor(async () => { const l = await t.list(); return l.length > 0 && l; });
    expect(back).toMatchObject({ id: letter!.id, replayCount: 1, attempts: 2 });
    expect(c.deadLetters.isBlocked('a')).toBe(true);
    expect(t.seen).toEqual([]);
    await c.stop();
  });

  it('blocks the Order again on a later waiting event that cannot be read either', async () => {
    const t = await breakable('second', 'a:1', 'a:3');
    for (const v of [1, 2, 3, 4]) await t.publish('a', v);
    const c = await t.start();
    await t.idle();
    const [first] = await t.list();
    t.bad.delete('a:1');
    await t.replay(first!.id);
    const [second] = await waitFor(async () => { const l = await t.list(); return l.length > 0 && l; });
    expect(second).toMatchObject({ streamId: 'a', failureReason: 'cannot read a:3', replayCount: 0 });
    expect(t.seen).toEqual(['a:1', 'a:2']);
    t.bad.clear();
    await t.replay(second!.id);
    await waitFor(async () => !c.deadLetters.isBlocked('a'));
    expect(t.seen).toEqual(['a:1', 'a:2', 'a:3', 'a:4']); // nothing twice
    await c.stop();
  });

  it('is refused at the limit, and unknown ids are not found', async () => {
    const t = await breakable('limit', 'a:1');
    await t.publish('a', 1);
    const c = await t.start();
    await t.idle();
    const { id } = (await t.list())[0]!;
    await t.replay(id, 1);
    await waitFor(async () => (await t.list()).length === 1);
    expect(await t.replay(id, 1)).toEqual({ outcome: 'refused', replayCount: 1 });
    expect(await t.list()).toHaveLength(1);
    expect(await t.replay('0-1')).toBeUndefined();
    await c.stop();
  });

  it('asked for twice at once happens once', async () => {
    const t = await breakable('twice', 'a:1');
    await t.publish('a', 1);
    const c = await t.start();
    await t.idle();
    await c.stop();
    const { id } = (await t.list())[0]!;
    const outcomes = await Promise.all([t.replay(id), t.replay(id)]);
    expect(outcomes.filter(Boolean)).toEqual([{ outcome: 'replayed', replayCount: 1 }]);
  });

  it('asked for while the consumer is down happens when it starts', async () => {
    const t = await breakable('down', 'a:1');
    await t.publish('a', 1);
    const first = await t.start();
    await t.idle();
    await first.stop();
    t.bad.clear();
    await t.replay((await t.list())[0]!.id);
    const second = await t.start();
    await waitFor(async () => !second.deadLetters.isBlocked('a'));
    expect(t.seen).toEqual(['a:1']);
    await second.stop();
  });

  it('rides out a temporary failure', async () => {
    let outages = 0;
    let broken = true;
    const t = await setup('ride', (key) => {
      if (key === 'a:1' && broken) throw new UnreadableEvent('not yet');
      if (key === 'a:2' && outages < 3) {
        outages++;
        throw new Error('database is down');
      }
    });
    await t.publish('a', 1);
    await t.publish('a', 2);
    const c = await t.start();
    await t.idle();
    broken = false;
    await requestReplay(rd.redis, t.target, (await t.list())[0]!.id, 5);
    await waitFor(async () => !c.deadLetters.isBlocked('a'));
    expect(outages).toBe(3);
    expect(t.seen.at(-1)).toBe('a:2');
    expect(await t.list()).toEqual([]);
    await c.stop();
  });

  it('works for an entry without an Order', async () => {
    const t = await setup('orderless');
    await t.raw({ data: '{not json' });
    const c = await t.start();
    await t.idle();
    await requestReplay(rd.redis, t.target, (await t.list())[0]!.id, 5);
    await waitFor(async () => (await t.list())[0]?.replayCount === 1);
    await c.stop();
  });

  it('leaves the Stream and the other groups as they were', async () => {
    const t = await breakable('alone', 'a:1');
    await ensureGroup(rd.redis, t.stream, 'other');
    await t.publish('a', 1);
    const c = await t.start();
    await t.idle();
    t.bad.clear();
    await t.replay((await t.list())[0]!.id);
    await waitFor(async () => !c.deadLetters.isBlocked('a'));
    expect(await rd.redis.xlen(t.stream)).toBe(1);
    expect(await groupBacklog(rd.redis, t.stream, 'other')).toEqual({ lag: 1, pending: 0 });
    await c.stop();
  });

  it('is forgotten by a reset of the group, but its count is not', async () => {
    const t = await breakable('resetreplay', 'a:1');
    await t.publish('a', 1);
    const first = await t.start();
    await t.idle();
    await first.stop();
    await t.replay((await t.list())[0]!.id);
    await resetGroup(rd.redis, t.stream, 'g');
    const second = await t.start();
    await t.idle();
    await new Promise((r) => setTimeout(r, 200)); // time for a leftover request to be carried out
    expect(await t.list()).toMatchObject([{ replayCount: 1, attempts: 1 }]);
    await second.stop();
  });
});

describe('a Discard', () => {
  it('freezes the Order: neither the waiting events nor later ones are handled, also after a restart', async () => {
    const t = await setup('freeze');
    await t.publish('a', 1);
    await t.publish('a', 2, { schemaVersion: 9 });
    await t.publish('a', 3);
    const first = await t.start();
    await t.idle();
    const { id } = (await t.list())[0]!;
    expect(await requestDiscard(rd.redis, t.target, id)).toBe(true);
    expect(await t.list()).toEqual([]);
    await waitFor(async () => first.deadLetters.discardedCount() === 1);
    expect(first.deadLetters.blockedCount()).toBe(0);
    await first.stop();
    const second = await t.start();
    await t.publish('a', 4);
    await t.publish('b', 1);
    await t.idle();
    expect(second.deadLetters.isFrozen('a')).toBe(true);
    expect(t.seen).toEqual(['a:1', 'b:1']);
    expect(await requestDiscard(rd.redis, t.target, id)).toBe(false); // it is gone
    await second.stop();
  });

  it('of an entry without an Order only removes it', async () => {
    const t = await setup('discard-orderless');
    await t.raw({ data: '{not json' });
    const c = await t.start();
    await t.idle();
    await requestDiscard(rd.redis, t.target, (await t.list())[0]!.id);
    await t.publish('a', 1);
    await waitFor(async () => t.seen.length === 1);
    expect(await t.list()).toEqual([]);
    expect(c.deadLetters.discardedCount()).toBe(0);
    await c.stop();
  });

  it('asked for while the consumer is down takes effect when it starts', async () => {
    const t = await setup('discard-down');
    await t.publish('a', 1, { schemaVersion: 9 });
    const first = await t.start();
    await t.idle();
    await first.stop();
    await requestDiscard(rd.redis, t.target, (await t.list())[0]!.id);
    const second = await t.start();
    await waitFor(async () => second.deadLetters.isFrozen('a'));
    await second.stop();
  });

  it('is forgotten by a reset of the group, which keeps the replay count', async () => {
    const t = await setup('discard-reset');
    await t.publish('a', 1, { schemaVersion: 9 });
    const first = await t.start();
    await t.idle();
    const { id } = (await t.list())[0]!;
    await requestReplay(rd.redis, t.target, id, 5);
    await waitFor(async () => (await t.list()).length === 1);
    await requestDiscard(rd.redis, t.target, id);
    await waitFor(async () => first.deadLetters.isFrozen('a'));
    await first.stop();
    await resetGroup(rd.redis, t.stream, 'g');
    const second = await t.start();
    await t.idle();
    expect(second.deadLetters.isFrozen('a')).toBe(false);
    expect(await t.list()).toMatchObject([{ id, replayCount: 1 }]);
    await second.stop();
  });
});

describe('resetGroup', () => {
  it('forgets the Dead letters and blocked Orders of its group, and only of its group', async () => {
    const t = await setup('reset');
    const other = { stream: t.stream, group: 'other' };
    await t.publish('a', 1, { schemaVersion: 9 });
    await t.publish('a', 2);
    const c = await t.start();
    await t.idle();
    await c.stop();
    const redis = rd.connect();
    await ensureGroup(rd.redis, t.stream, 'other');
    const abort = new AbortController();
    const done = consume<unknown>({ redis, ...other, consumer: 'c', deadLetters: await openDeadLetters({ redis, ...other, service: 's' }), signal: abort.signal, blockMs: 50, handler: async (raw) => void readEvent(raw) });
    await waitFor(async () => (await countDeadLetters(rd.redis, other)) === 1);
    abort.abort();
    await done;

    await resetGroup(rd.redis, t.stream, 'g');
    expect(await t.list()).toEqual([]);
    expect(await countDeadLetters(rd.redis, other)).toBe(1);
    const again = await openDeadLetters({ redis: rd.redis, ...t.target, service: 's' });
    expect(again.blockedCount()).toBe(0);
  });
});

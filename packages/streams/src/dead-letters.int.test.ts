import { randomUUID } from 'node:crypto';
import { createTestRedis, waitFor, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consume, countDeadLetters, ensureGroup, groupBacklog, listDeadLetters, openDeadLetters, publishEvent, readEvent, resetGroup, UnreadableEvent } from './index';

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
      { id, streamId: 'a', type: 'StockReserved', attempts: 1, failureReason: expect.stringMatching(reason), failedAt: expect.any(String), failedService: 'test-service', data },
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

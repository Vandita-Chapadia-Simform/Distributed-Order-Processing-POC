import { createTestRedis, waitFor, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consume, ensureGroup, groupBacklog, HaltConsumer, publishEvent, resetGroup, watchProgress } from './index';

let rd: TestRedis;
beforeAll(() => {
  rd = createTestRedis();
});
afterAll(() => rd.drop());

const event = (n: number) => ({ eventId: `e${n}`, type: 'T', streamId: 's', version: n });
const pendingCount = async (stream: string, group: string) => Number((await rd.redis.xpending(stream, group))[0]);

function run(stream: string, group: string, handler: (e: { version: number }) => Promise<void>, extra: object = {}) {
  const abort = new AbortController();
  const done = consume<{ version: number }>({
    redis: rd.connect(),
    stream,
    group,
    consumer: 'c1',
    handler,
    signal: abort.signal,
    blockMs: 50,
    retryDelayMs: 20,
    ...extra,
  });
  return { abort, done };
}

describe('consume', () => {
  it('delivers entries in order and acknowledges each after its handler succeeds', async () => {
    const stream = `${rd.stream}.ok`;
    await ensureGroup(rd.redis, stream, 'g');
    for (const n of [1, 2, 3]) await publishEvent(rd.redis, stream, event(n));
    const seen: number[] = [];
    const { abort, done } = run(stream, 'g', async (e) => void seen.push(e.version));
    await waitFor(async () => seen.length === 3);
    await waitFor(async () => (await pendingCount(stream, 'g')) === 0);
    abort.abort();
    await done;
    expect(seen).toEqual([1, 2, 3]);
    await rd.redis.del(stream);
  });

  it('keeps an entry pending when its handler fails and retries it until it succeeds', async () => {
    const stream = `${rd.stream}.retry`;
    await ensureGroup(rd.redis, stream, 'g');
    await publishEvent(rd.redis, stream, event(1));
    let attempts = 0;
    const errors: unknown[] = [];
    const { abort, done } = run(
      stream,
      'g',
      async () => {
        if (++attempts < 3) throw new Error('transient');
      },
      { onError: (e: unknown) => errors.push(e) },
    );
    await waitFor(async () => attempts >= 3);
    await waitFor(async () => (await pendingCount(stream, 'g')) === 0);
    abort.abort();
    await done;
    expect(errors).toHaveLength(2);
    await rd.redis.del(stream);
  });

  it('redelivers an entry left pending by a consumer that crashed before acknowledging', async () => {
    const stream = `${rd.stream}.crash`;
    await ensureGroup(rd.redis, stream, 'g');
    await publishEvent(rd.redis, stream, event(1));
    // a first consumer reads the entry and "crashes" without acking
    await rd.connect().xreadgroup('GROUP', 'g', 'c1', 'COUNT', 1, 'STREAMS', stream, '>');
    expect(await pendingCount(stream, 'g')).toBe(1);

    const seen: number[] = [];
    const { abort, done } = run(stream, 'g', async (e) => void seen.push(e.version));
    await waitFor(async () => seen.length === 1);
    await waitFor(async () => (await pendingCount(stream, 'g')) === 0);
    abort.abort();
    await done;
    await rd.redis.del(stream);
  });

  it('rejects when a handler throws HaltConsumer and leaves the entry pending', async () => {
    const stream = `${rd.stream}.halt`;
    await ensureGroup(rd.redis, stream, 'g');
    await publishEvent(rd.redis, stream, event(1));
    const { done } = run(stream, 'g', async () => {
      throw new HaltConsumer('gap');
    });
    await expect(done).rejects.toThrow('gap');
    expect(await pendingCount(stream, 'g')).toBe(1);
    await rd.redis.del(stream);
  });

  it('stops promptly when aborted, even in the middle of a retry delay', async () => {
    const stream = `${rd.stream}.abort`;
    await ensureGroup(rd.redis, stream, 'g');
    await publishEvent(rd.redis, stream, event(1));
    let failures = 0;
    const { abort, done } = run(
      stream,
      'g',
      async () => {
        failures++;
        throw new Error('always');
      },
      { retryDelayMs: 10_000 },
    );
    await waitFor(async () => failures >= 1);
    const started = Date.now();
    abort.abort();
    await done;
    expect(Date.now() - started).toBeLessThan(1000);
    await rd.redis.del(stream);
  });
});

describe('watching for a stuck consumer', () => {
  it('names the entry and the failure once one entry has failed for longer than the limit, and clears when it succeeds', async () => {
    const stream = `${rd.stream}.stuck`;
    await ensureGroup(rd.redis, stream, 'g');
    const id = await publishEvent(rd.redis, stream, event(1));
    let down = true;
    const progress = watchProgress(150);
    const { abort, done } = run(stream, 'g', async () => {
      if (down) throw new Error('database is down');
    }, { progress });
    await waitFor(async () => progress.stuck() !== undefined);
    expect(progress.stuck()).toContain(id);
    expect(progress.stuck()).toContain('database is down');
    down = false;
    await waitFor(async () => progress.stuck() === undefined);
    abort.abort();
    await done;
    expect(await pendingCount(stream, 'g')).toBe(0);
    await rd.redis.del(stream);
  });

  it('notices a handler that never answers', async () => {
    const stream = `${rd.stream}.hung`;
    await ensureGroup(rd.redis, stream, 'g');
    await publishEvent(rd.redis, stream, event(1));
    let release = () => undefined as void;
    const progress = watchProgress(100);
    const { abort, done } = run(stream, 'g', () => new Promise<void>((resolve) => (release = resolve)), { progress });
    await waitFor(async () => progress.stuck() !== undefined);
    release();
    await waitFor(async () => progress.stuck() === undefined);
    abort.abort();
    await done;
    await rd.redis.del(stream);
  });

  it('says nothing of a shorter failure, nor of a consumer with nothing to read', async () => {
    const stream = `${rd.stream}.notstuck`;
    await ensureGroup(rd.redis, stream, 'g');
    await publishEvent(rd.redis, stream, event(1));
    let attempts = 0;
    const progress = watchProgress(1000);
    const reported: unknown[] = [];
    const { abort, done } = run(stream, 'g', async () => {
      reported.push(progress.stuck());
      if (++attempts < 3) throw new Error('transient');
    }, { progress });
    await waitFor(async () => attempts === 3 && (await pendingCount(stream, 'g')) === 0);
    await new Promise((r) => setTimeout(r, 1200)); // idle for longer than the limit
    expect(reported).toEqual([undefined, undefined, undefined]);
    expect(progress.stuck()).toBeUndefined();
    abort.abort();
    await done;
    await rd.redis.del(stream);
  });
});

describe('groupBacklog', () => {
  it('counts the entries a group has not read yet, and those it read but has not acknowledged', async () => {
    const stream = `${rd.stream}.backlog`;
    await ensureGroup(rd.redis, stream, 'g');
    expect(await groupBacklog(rd.redis, stream, 'g')).toEqual({ lag: 0, pending: 0 });
    for (const n of [1, 2, 3]) await publishEvent(rd.redis, stream, event(n));
    expect(await groupBacklog(rd.redis, stream, 'g')).toEqual({ lag: 3, pending: 0 });

    await rd.redis.xreadgroup('GROUP', 'g', 'c1', 'COUNT', 2, 'STREAMS', stream, '>'); // read two, acknowledge none
    expect(await groupBacklog(rd.redis, stream, 'g')).toEqual({ lag: 1, pending: 2 });
    await rd.redis.del(stream);
  });

  it('is zero for a group that does not exist yet, so nothing waits on it', async () => {
    const stream = `${rd.stream}.nogroup`;
    await publishEvent(rd.redis, stream, event(1));
    expect(await groupBacklog(rd.redis, stream, 'nobody')).toEqual({ lag: 0, pending: 0 });
    await rd.redis.del(stream);
  });
});

describe('resetGroup', () => {
  it('rewinds a group to the start and forgets what it had read, delivered or left pending', async () => {
    const stream = `${rd.stream}.reset`;
    await ensureGroup(rd.redis, stream, 'g');
    for (const n of [1, 2, 3]) await publishEvent(rd.redis, stream, event(n));
    await rd.redis.xreadgroup('GROUP', 'g', 'c1', 'COUNT', 3, 'STREAMS', stream, '>');
    expect((await groupBacklog(rd.redis, stream, 'g')).pending).toBe(3);

    await resetGroup(rd.redis, stream, 'g');
    expect(await groupBacklog(rd.redis, stream, 'g')).toEqual({ lag: 3, pending: 0 });

    const seen: number[] = [];
    const { abort, done } = run(stream, 'g', async (e) => void seen.push(e.version));
    await waitFor(async () => seen.length === 3);
    abort.abort();
    await done;
    expect(seen).toEqual([1, 2, 3]); // everything again, in order
    await rd.redis.del(stream);
  });

  it('creates the group when it was missing, and leaves the stream itself untouched', async () => {
    const stream = `${rd.stream}.reset-new`;
    for (const n of [1, 2]) await publishEvent(rd.redis, stream, event(n));
    await resetGroup(rd.redis, stream, 'fresh');
    expect(await groupBacklog(rd.redis, stream, 'fresh')).toEqual({ lag: 2, pending: 0 });
    expect(await rd.redis.xlen(stream)).toBe(2);
    await rd.redis.del(stream);
  });

  it('does not touch the other groups of the stream', async () => {
    const stream = `${rd.stream}.reset-other`;
    await ensureGroup(rd.redis, stream, 'a');
    await ensureGroup(rd.redis, stream, 'b');
    await publishEvent(rd.redis, stream, event(1));
    await rd.redis.xreadgroup('GROUP', 'b', 'c1', 'STREAMS', stream, '>');
    await resetGroup(rd.redis, stream, 'a');
    expect(await groupBacklog(rd.redis, stream, 'b')).toEqual({ lag: 0, pending: 1 });
    await rd.redis.del(stream);
  });
});

describe('the Stream as the source to replay from', () => {
  it('is never trimmed: every published event is still there, however many', async () => {
    const stream = `${rd.stream}.history`;
    const pipeline = rd.redis.pipeline();
    for (let n = 1; n <= 2500; n++) pipeline.xadd(stream, '*', 'data', JSON.stringify(event(n)));
    await pipeline.exec();
    await publishEvent(rd.redis, stream, event(2501));
    expect(await rd.redis.xlen(stream)).toBe(2501);
    const first = await rd.redis.xrange(stream, '-', '+', 'COUNT', 1);
    expect(JSON.parse(first[0]![1][1] as string).version).toBe(1); // the oldest is still the first
    await rd.redis.del(stream);
  });

  it('is on a Redis that persists every write to an append-only file', async () => {
    const [, appendonly] = (await rd.redis.config('GET', 'appendonly')) as string[];
    expect(appendonly).toBe('yes');
  });
});

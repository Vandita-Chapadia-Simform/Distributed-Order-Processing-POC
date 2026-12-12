import { createTestRedis, waitFor, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { consume, ensureGroup, HaltConsumer, publishEvent } from './index';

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

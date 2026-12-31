import { randomUUID } from 'node:crypto';
import { auditResponseSchema, deadLettersResponseSchema, OPERATOR_HEADER, replayResponseSchema, statsResponseSchema } from '@dop/contracts';
import { connectRabbit, declareTopology, deleteTopology, systemTopology, type Rabbit } from '@dop/messaging';
import { consume, ensureGroup, openDeadLetters, publishEvent, readEvent } from '@dop/streams';
import { createTestApp, createTestRedis, testPrefix, testUrls, waitFor, type TestApp, type TestRedis } from '@dop/testing';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { createOps, type Ops } from './ops';

// Stream Dead letters as ops-api shows them. A consumer of the shared streams package stands in for projector-service.
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [30, 60, 90] });
const OPERATOR = { [OPERATOR_HEADER]: 'op-ada' };
let rabbit: Rabbit;
let rd: TestRedis;
let bull: Redis;
let ops: Ops;
let app: TestApp;
let stream: string;
let projectorDlq: string;
let stop: () => Promise<void>;
const orderId = randomUUID();
let entryId: string;
const event = { eventId: randomUUID(), schemaVersion: 7, type: 'StockReserved', streamId: orderId, version: 2 };

beforeAll(async () => {
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  rd = createTestRedis();
  bull = new Redis(testUrls.redis, { maxRetriesPerRequest: null });
  stream = `${rd.stream}.events`;
  projectorDlq = `${stream}.projector.dlq`;
  ops = createOps({
    channel: rabbit.channel,
    redis: rd.redis,
    auditStream: rd.stream,
    topology: topo,
    jobQueues: [],
    streamGroups: [
      { stream, group: 'projector' },
      { stream, group: 'analytics' },
    ],
    bullConnection: bull,
  });
  app = await createTestApp(buildApp({ serviceName: 'ops-api', ops }));
  await ensureGroup(rd.redis, stream, 'projector');
  await ensureGroup(rd.redis, stream, 'analytics');
  entryId = await publishEvent(rd.redis, stream, event);
  const redis = rd.connect();
  const target = { stream, group: 'projector' };
  const abort = new AbortController();
  const done = consume<unknown>({ redis, ...target, consumer: 'c', deadLetters: await openDeadLetters({ redis, ...target, service: 'projector-service' }), signal: abort.signal, blockMs: 50, handler: async (raw) => void readEvent(raw) });
  stop = async () => (abort.abort(), done);
  await waitFor(async () => (await list()).length === 1);
});
afterAll(async () => {
  await stop();
  await app.close();
  await ops.close();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  bull.disconnect();
  await rd.drop();
});

const list = async (query = '') => deadLettersResponseSchema.parse((await app.inject({ method: 'GET', url: `/dead-letters${query}` })).json()).deadLetters;
const replay = (id = entryId) => app.inject({ method: 'POST', url: `/dead-letters/${projectorDlq}/${id}/replay`, headers: OPERATOR });
/** Wait for the consumer to have tried again and failed, the `n`th time. */
const returned = (n: number) => waitFor(async () => (await list())[0]?.replayCount === n);

describe('Stream Dead letters in ops-api', () => {
  it('lists them with their context, beside those of the other transports', async () => {
    expect(await list()).toEqual([
      { source: 'stream', queue: projectorDlq, id: entryId, routingKey: 'StockReserved', attempts: 1, failureReason: 'unsupported schemaVersion 7', failedAt: expect.any(String), failedService: 'projector-service', replayCount: 0, payload: event },
    ]);
  });

  it('filters by the queue of one group', async () => {
    expect(await list(`?queue=${projectorDlq}`)).toHaveLength(1);
    expect(await list(`?queue=${stream}.analytics.dlq`)).toEqual([]);
    expect((await app.inject({ method: 'GET', url: `/dead-letters?queue=${stream}.nobody.dlq` })).statusCode).toBe(404);
  });

  it('counts them in the stats', async () => {
    const stats = statsResponseSchema.parse((await app.inject({ method: 'GET', url: '/stats' })).json());
    expect(stats.streams).toEqual([
      { name: stream, group: 'projector', lag: 0, pending: 0, deadLetters: 1 },
      { name: stream, group: 'analytics', lag: 1, pending: 0, deadLetters: 0 },
    ]);
    expect(stats.deadLetters).toBe(1);
  });

  it('replays one: it is handed over, and returns with its count one higher if it fails again', async () => {
    const res = await replay();
    expect(res.statusCode).toBe(200);
    expect(replayResponseSchema.parse(res.json())).toEqual({ replayed: 1, refused: 0, results: [{ queue: projectorDlq, id: entryId, outcome: 'replayed', replayCount: 1 }] });
    await returned(1);
    expect((await list())[0]).toMatchObject({ id: entryId, replayCount: 1 });
  });

  it('replays them with all the others, or by queue', async () => {
    for (const [i, query] of ['', `?queue=${projectorDlq}`].entries()) {
      const res = await app.inject({ method: 'POST', url: `/dead-letters/replay${query}`, headers: OPERATOR });
      expect(replayResponseSchema.parse(res.json()).results).toMatchObject([{ id: entryId, outcome: 'replayed', replayCount: 2 + i }]);
      await returned(2 + i);
    }
  });

  it('refuses the 6th Replay with 409, and records each one it made against the Operator', async () => {
    for (const n of [4, 5]) {
      expect((await replay()).statusCode).toBe(200);
      await returned(n);
    }
    const res = await replay();
    expect(res.statusCode).toBe(409);
    expect(replayResponseSchema.parse(res.json()).results).toMatchObject([{ outcome: 'refused', replayCount: 5, reason: expect.stringContaining('5 times') }]);
    expect(await list()).toHaveLength(1);
    const { entries } = auditResponseSchema.parse((await app.inject({ method: 'GET', url: '/audit' })).json());
    expect(entries).toHaveLength(5);
    expect(entries[0]).toMatchObject({ action: 'replay', source: 'stream', queue: projectorDlq, id: entryId, failureReason: 'unsupported schemaVersion 7', operator: { id: 'op-ada' } });
  });

  it('answers 404 for one that is not there', async () => {
    expect((await replay('0-1')).statusCode).toBe(404);
  });

  it('discards one for good, against the Operator, whatever its replay count', async () => {
    const url = `/dead-letters/${projectorDlq}/${entryId}`;
    expect((await app.inject({ method: 'DELETE', url })).statusCode).toBe(400); // no Operator
    expect((await app.inject({ method: 'DELETE', url, headers: OPERATOR })).statusCode).toBe(204);
    expect(await list()).toEqual([]);
    const { entries } = auditResponseSchema.parse((await app.inject({ method: 'GET', url: '/audit' })).json());
    expect(entries[0]).toMatchObject({ action: 'discard', source: 'stream', id: entryId, operator: { id: 'op-ada' } });
    expect((await app.inject({ method: 'DELETE', url, headers: OPERATOR })).statusCode).toBe(404);
  });
});

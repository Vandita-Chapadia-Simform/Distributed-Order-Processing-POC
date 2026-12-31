import { randomUUID } from 'node:crypto';
import { deadLettersResponseSchema, OPERATOR_HEADER, replayResponseSchema, statsResponseSchema } from '@dop/contracts';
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

  it('does not replay or discard them yet', async () => {
    const all = await app.inject({ method: 'POST', url: '/dead-letters/replay', headers: OPERATOR });
    expect(replayResponseSchema.parse(all.json()).results).toEqual([]);
    expect((await app.inject({ method: 'POST', url: `/dead-letters/${projectorDlq}/${entryId}/replay`, headers: OPERATOR })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/dead-letters/${projectorDlq}/${entryId}`, headers: OPERATOR })).statusCode).toBe(404);
    expect(await list()).toHaveLength(1);
  });
});

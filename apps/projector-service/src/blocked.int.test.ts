import { randomUUID } from 'node:crypto';
import { orderSummarySchema, orderTimelineSchema, readModelsResponseSchema, type EventEnvelope } from '@dop/contracts';
import { listDeadLetters, publishEvent, requestDiscard, requestReplay, UnreadableEvent } from '@dop/streams';
import { createTestApp, createTestDb, createTestRedis, testUrls, waitFor, type TestApp, type TestDb, type TestRedis } from '@dop/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { analyticsModel } from './analytics';
import { buildApp } from './app';
import { orderPlaced, paymentSucceeded, stockReserved } from './fixtures';
import { projectorMigrations } from './migrations';
import { startProjector, summaryModel, type ReadModel, type RunningProjector } from './projection';

let db: TestDb;
let rd: TestRedis;
let stream: string;
let app: TestApp;
let summary: RunningProjector;
let analytics: RunningProjector;
/** Events the summary model cannot read, until they are taken out: how these tests break and fix the code. */
const unreadable = new Set<string>();
const breakable: ReadModel = {
  ...summaryModel,
  handle: async (pool, event) => {
    if (unreadable.has(event.eventId)) throw new UnreadableEvent('cannot read this yet');
    return summaryModel.handle(pool, event);
  },
};

beforeAll(async () => {
  rd = createTestRedis();
});
afterAll(() => rd.drop());
beforeEach(async () => {
  db = await createTestDb(testUrls.projections, projectorMigrations());
  stream = `${rd.stream}.${randomUUID().slice(0, 8)}`;
  const start = (model: ReadModel, group: string) => startProjector({ pool: db.pool, redis: rd.connect(), stream, group, consumer: 't', model, blockMs: 50, retryDelayMs: 20 });
  summary = await start(breakable, 'projector');
  analytics = await start(analyticsModel, 'analytics');
  app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool, projectors: [summary, analytics] }));
});
afterEach(async () => {
  await summary.stop();
  await analytics.stop();
  await app.close();
  await db.drop();
});

const publish = (e: EventEnvelope) => publishEvent(rd.redis, stream, e);
const caughtUp = () => waitFor(async () => (await Promise.all([summary.status(), analytics.status()])).every((s) => s.caughtUp), 8000, 25);
const get = (url: string) => app.inject({ method: 'GET', url });
const letters = (group: string) => listDeadLetters(rd.redis, { stream, group });
const models = async () => Object.fromEntries(readModelsResponseSchema.parse((await get('/admin/read-models')).json()).readModels.map((m) => [m.name, m]));

describe('an event a read model cannot read', () => {
  it('blocks its Order, served as stale with its last good data, while other Orders are projected', async () => {
    const [a, b] = [randomUUID(), randomUUID()];
    await publish(orderPlaced({}, a));
    await publish({ ...stockReserved(a), schemaVersion: 2 });
    await publish(paymentSucceeded(a)); // version 3: without blocking, a gap that halts the read model
    await publish(orderPlaced({}, b));
    await publish(stockReserved(b));
    await caughtUp();

    expect(orderSummarySchema.parse((await get(`/orders/${a}`)).json())).toMatchObject({ status: 'Placed', version: 1, stale: true });
    const timeline = orderTimelineSchema.parse((await get(`/orders/${a}/timeline`)).json());
    expect(timeline.stale).toBe(true);
    expect(timeline.entries.map((e) => e.version)).toEqual([1]);
    expect(orderSummarySchema.parse((await get(`/orders/${b}`)).json())).toMatchObject({ status: 'StockReserved', version: 2 });
    expect((await get(`/orders/${b}`)).json()).not.toHaveProperty('stale');
    expect((await get(`/orders/${b}/timeline`)).json()).not.toHaveProperty('stale');

    expect(await models()).toMatchObject({ summary: { state: 'running', blockedOrders: 1, caughtUp: true }, analytics: { state: 'running', blockedOrders: 1, caughtUp: true } });
    expect((await get('/health')).statusCode).toBe(200);
    expect(await letters('projector')).toMatchObject([{ streamId: a, type: 'StockReserved', failedService: 'projector-service' }]);
    expect(await letters('analytics')).toHaveLength(1); // each group has its own
  });

  it('answers 404 as before when it was the first event of the Order', async () => {
    const a = randomUUID();
    await publish(orderPlaced({ payload: { customerId: 'c1' } }, a)); // the payload is missing its lines
    await publish(stockReserved(a));
    await caughtUp();
    const res = await get(`/orders/${a}`);
    expect(res.statusCode).toBe(404);
    expect(res.headers['retry-after']).toBe('1');
    expect((await letters('projector'))[0]!.failureReason).toMatch(/invalid OrderPlaced payload.*lines/);
  });

  it('blocks the Order in the group that failed only', async () => {
    const a = randomUUID();
    const placed = orderPlaced({}, a);
    unreadable.add(placed.eventId);
    await publish(placed);
    await caughtUp();
    expect(await models()).toMatchObject({ summary: { blockedOrders: 1 }, analytics: { blockedOrders: 0 } });
    expect((await get('/customers/c1/stats')).json()).toMatchObject({ ordersPlaced: 1 });
  });
});

describe('replaying the Dead letter of a read model', () => {
  it('leaves the Order as if nothing had failed', async () => {
    const [failed, control] = [randomUUID(), randomUUID()];
    const history = (id: string) => [orderPlaced({}, id), stockReserved(id), paymentSucceeded(id)];
    const events = history(failed);
    unreadable.add(events[0]!.eventId);
    for (const e of [...events, ...history(control)]) await publish(e);
    await caughtUp();
    expect((await get(`/orders/${failed}`)).statusCode).toBe(404);

    unreadable.clear();
    await requestReplay(rd.redis, { stream, group: 'projector' }, (await letters('projector'))[0]!.id, 5);
    await waitFor(async () => !summary.isStale(failed));
    const view = async (id: string) => {
      const order = { ...(await get(`/orders/${id}`)).json(), orderId: 'any' };
      const timeline = orderTimelineSchema.parse((await get(`/orders/${id}/timeline`)).json());
      return { order, stale: timeline.stale, entries: timeline.entries.map((e) => [e.version, e.type]) };
    };
    expect(await view(failed)).toEqual(await view(control));
    expect((await get('/customers/c1/stats')).json()).toMatchObject({ ordersPlaced: 2 });
    expect(await models()).toMatchObject({ summary: { blockedOrders: 0, state: 'running' } });
  });
});

describe('discarding the Dead letter of a read model', () => {
  it('freezes the Order at its last good data for good, in that read model only, until a rebuild can read the event', async () => {
    const a = randomUUID();
    const reserved = stockReserved(a);
    unreadable.add(reserved.eventId);
    for (const e of [orderPlaced({}, a), reserved, paymentSucceeded(a)]) await publish(e);
    await caughtUp();
    await requestDiscard(rd.redis, { stream, group: 'projector' }, (await letters('projector'))[0]!.id);
    await waitFor(async () => (await models()).summary!.discardedOrders === 1);
    await publish(orderPlaced({ type: 'StockCommitted', version: 4, payload: {} }, a)); // later still: must change nothing, and not halt
    await caughtUp();
    expect((await get(`/orders/${a}`)).json()).toMatchObject({ status: 'Placed', version: 1, stale: true });
    expect((await get(`/orders/${a}/timeline`)).json()).toMatchObject({ stale: true, entries: [{ version: 1 }] });
    expect(await models()).toMatchObject({ summary: { state: 'running', blockedOrders: 0, discardedOrders: 1 }, analytics: { blockedOrders: 0, discardedOrders: 0 } });
    expect((await get('/health')).statusCode).toBe(200);

    unreadable.clear();
    await summary.rebuild();
    await caughtUp();
    const res = (await get(`/orders/${a}`)).json();
    expect(res).toMatchObject({ status: 'Paid', version: 4 });
    expect(res).not.toHaveProperty('stale');
    expect(await models()).toMatchObject({ summary: { discardedOrders: 0 } });
  });
});

describe('rebuilding a read model with a Blocked Order', () => {
  it('completes and lists a still unreadable event once, leaving the other group alone', async () => {
    const a = randomUUID();
    await publish(orderPlaced({}, a));
    await publish({ ...stockReserved(a), schemaVersion: 2 });
    await caughtUp();
    const [before] = await letters('projector');
    await summary.rebuild();
    await caughtUp();
    const after = await letters('projector');
    expect(after.map((d) => d.id)).toEqual([before!.id]);
    expect((await get(`/orders/${a}`)).json()).toMatchObject({ version: 1, stale: true });
    expect(await letters('analytics')).toHaveLength(1);
  });

  it('completes the Order once its event can be read', async () => {
    const a = randomUUID();
    const reserved = stockReserved(a);
    unreadable.add(reserved.eventId);
    for (const e of [orderPlaced({}, a), reserved, paymentSucceeded(a)]) await publish(e);
    await caughtUp();
    expect((await get(`/orders/${a}`)).json()).toMatchObject({ version: 1, stale: true });

    unreadable.delete(reserved.eventId);
    await summary.rebuild();
    await caughtUp();
    const res = (await get(`/orders/${a}`)).json();
    expect(res).toMatchObject({ status: 'Paid', version: 3 });
    expect(res).not.toHaveProperty('stale');
    expect(await letters('projector')).toEqual([]);
  });
});

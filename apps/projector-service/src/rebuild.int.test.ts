import { randomUUID } from 'node:crypto';
import {
  customerStatsSchema,
  haltedHealthResponseSchema,
  orderSummarySchema,
  orderTimelineSchema,
  readModelsResponseSchema,
  rebuildResponseSchema,
  type EventEnvelope,
  stuckHealthResponseSchema,
} from '@dop/contracts';
import { groupBacklog, publishEvent } from '@dop/streams';
import { createTestApp, createTestDb, createTestRedis, outage, testUrls, waitFor, type TestApp, type TestDb, type TestRedis } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyticsModel } from './analytics';
import { buildApp } from './app';
import { orderCancelled, orderConfirmed, orderPlaced, orderRejected, paymentSucceeded, stockCommitted, stockReserved, cancellationRequested } from './fixtures';
import { projectorMigrations } from './migrations';
import { GapError, RebuildInProgressError, startProjector, summaryModel, type RunningProjector } from './projection';

let db: TestDb;
let rd: TestRedis;
const running: RunningProjector[] = [];

beforeAll(async () => {
  db = await createTestDb(testUrls.projections, projectorMigrations());
  rd = createTestRedis();
});
afterAll(async () => {
  await Promise.all(running.map((p) => p.stop()));
  await rd.drop();
  await db.drop();
});

/** Start a projector for one read model on its own consumer group. */
async function start(model = summaryModel, group = model.name === 'summary' ? 'projector' : model.name, errors: unknown[] = [], stream = rd.stream) {
  const p = await startProjector({ pool: db.pool, redis: rd.connect(), stream, group, consumer: `t-${randomUUID()}`, model, blockMs: 50, retryDelayMs: 20, onError: (e) => errors.push(e) });
  running.push(p);
  return p;
}
const publish = (e: EventEnvelope) => publishEvent(rd.redis, rd.stream, e);
const caughtUp = (p: RunningProjector) => waitFor(async () => (await p.backlog()).lag === 0 && (await p.backlog()).pending === 0, 8000, 25);

/** The history of orders that ended in different ways; returns their ids. */
async function placeHistory(customer = 'c1'): Promise<{ confirmed: string; cancelled: string; rejected: string }> {
  const place = (id: string) => orderPlaced({ payload: { customerId: customer, lines: [{ sku: 'SKU-WIDGET', qty: 1, unitPriceCents: 1000 }], totalCents: 1000, simulate: 'success' } }, id);
  const confirmed = randomUUID();
  for (const e of [place(confirmed), stockReserved(confirmed), paymentSucceeded(confirmed), stockCommitted(confirmed, 4), orderConfirmed(confirmed, 5)]) await publish(e);
  const cancelled = randomUUID();
  for (const e of [place(cancelled), stockReserved(cancelled), cancellationRequested(cancelled, 'StockReserved', 3), orderCancelled(cancelled, 4)]) await publish(e);
  const rejected = randomUUID();
  for (const e of [place(rejected), orderRejected(rejected)]) await publish(e);
  return { confirmed, cancelled, rejected };
}

/** Everything the read models say about these orders, through the HTTP API. */
async function snapshot(app: TestApp, ids: string[]) {
  const out: Record<string, unknown> = {};
  for (const id of ids) {
    out[id] = {
      summary: orderSummarySchema.parse((await app.inject({ method: 'GET', url: `/orders/${id}` })).json()),
      timeline: orderTimelineSchema.parse((await app.inject({ method: 'GET', url: `/orders/${id}/timeline` })).json()),
    };
  }
  return out;
}
const rows = async (table: string) => (await db.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

// ------------------------------------------------------------------ rebuild

describe('rebuilding the read models', () => {
  it('empties them and rewinds the group, and what is built again equals what was there before', async () => {
    const projector = await start();
    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool, projectors: [projector] }));
    const ids = Object.values(await placeHistory());
    await caughtUp(projector);
    const before = await snapshot(app, ids);

    // Rows that no event explains: only a real truncate can remove them.
    const ghost = randomUUID();
    await db.pool.query(
      `INSERT INTO order_summary (order_id, status, customer_id, total_cents, lines, simulate, placed_at, version) VALUES ($1, 'Placed', 'ghost', 1, '[]', 'success', now(), 1)`,
      [ghost],
    );
    await db.pool.query(`INSERT INTO order_timeline (stream_id, version, type, actor, occurred_at, payload) VALUES ($1, 1, 'OrderPlaced', '{}', now(), '{}')`, [ghost]);
    await db.pool.query(`INSERT INTO projection_checkpoint (stream_id, last_version) VALUES ($1, 1)`, [ghost]);

    await projector.rebuild();
    await caughtUp(projector);

    expect(await snapshot(app, ids)).toEqual(before); // equal to what they were
    for (const [table, column] of [['order_summary', 'order_id'], ['order_timeline', 'stream_id'], ['projection_checkpoint', 'stream_id']]) {
      expect((await db.pool.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [ghost])).rowCount, table).toBe(0);
    }
    await app.close();
    await projector.stop();
  });

  it('replays every event from the start of the Stream, not only the new ones, and leaves the Stream alone', async () => {
    const projector = await start();
    await placeHistory();
    await caughtUp(projector);
    const length = await rd.redis.xlen(rd.stream);
    const timeline = await rows('order_timeline');

    await projector.rebuild();
    await caughtUp(projector);
    expect(await rows('order_timeline')).toBe(timeline);
    expect(await rd.redis.xlen(rd.stream)).toBe(length); // a rebuild never writes or trims the Stream
    await projector.stop();
  });

  it('picks up events published after the rebuild too', async () => {
    const projector = await start();
    await projector.rebuild();
    const id = randomUUID();
    await publish(orderPlaced({}, id));
    await waitFor(async () => (await db.pool.query('SELECT 1 FROM order_summary WHERE order_id = $1', [id])).rowCount === 1);
    await projector.stop();
  });

  it('clears entries that were left pending, so a half-processed run cannot look like a gap', async () => {
    const projector = await start();
    await placeHistory();
    await caughtUp(projector);
    await projector.stop();
    // A consumer that read entries and crashed before acknowledging them.
    await rd.redis.xgroup('SETID', rd.stream, 'projector', '0');
    await rd.redis.xreadgroup('GROUP', 'projector', 'dead-consumer', 'COUNT', 5, 'STREAMS', rd.stream, '>');
    expect((await groupBacklog(rd.redis, rd.stream, 'projector')).pending).toBe(5);

    const again = await start();
    await again.rebuild();
    await caughtUp(again);
    expect(await again.backlog()).toEqual({ lag: 0, pending: 0 });
    expect(again.halted()).toBeUndefined();
    await again.stop();
  });

  it('refuses a second rebuild while one is under way', async () => {
    const projector = await start();
    const results = await Promise.allSettled([projector.rebuild(), projector.rebuild()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(RebuildInProgressError);
    await projector.stop();
  });
});

describe('a rebuild that is interrupted', () => {
  it('leaves the read model whole when Redis fails before the group was rewound: a restart still ends with every order', async () => {
    const first = await start();
    const ids = Object.values(await placeHistory());
    await caughtUp(first);
    await first.stop();

    // Redis refuses to destroy the group: the rebuild dies after its first step.
    const flaky = new Proxy(rd.connect(), {
      get(target, key) {
        if (key === 'xgroup') return (...args: unknown[]) => (args[0] === 'DESTROY' ? Promise.reject(new Error('redis went away')) : (target.xgroup as (...a: unknown[]) => unknown)(...args));
        const value = target[key as keyof typeof target];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const broken = await startProjector({ pool: db.pool, redis: flaky, stream: rd.stream, group: 'projector', consumer: 'flaky', blockMs: 50, retryDelayMs: 20 });
    await expect(broken.rebuild()).rejects.toThrow('redis went away');
    await broken.stop();

    // The process restarts. If the tables had been emptied while the group kept its place, orders would be missing now.
    const again = await start();
    await caughtUp(again);
    for (const id of ids) expect((await db.pool.query('SELECT 1 FROM order_summary WHERE order_id = $1', [id])).rowCount, id).toBe(1);
    expect(again.halted()).toBeUndefined();
    await again.stop();
  });
});

// ----------------------------------------------------------- the HTTP surface

describe('the admin API of the read models', () => {
  it('lists each read model with its group, state and how far behind it is', async () => {
    const projector = await start();
    await placeHistory();
    await caughtUp(projector);
    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool, projectors: [projector] }));
    const res = await app.inject({ method: 'GET', url: '/admin/read-models' });
    expect(res.statusCode).toBe(200);
    expect(readModelsResponseSchema.parse(res.json()).readModels).toEqual([{ name: 'summary', group: 'projector', state: 'running', reason: null, lag: 0, pending: 0, caughtUp: true }]);
    await app.close();
    await projector.stop();
  });

  it('rebuilds a read model on request: 202 once it is emptied and rewound, then it catches up', async () => {
    const projector = await start();
    const ids = Object.values(await placeHistory());
    await caughtUp(projector);
    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool, projectors: [projector] }));
    const before = await snapshot(app, ids);

    const res = await app.inject({ method: 'POST', url: '/admin/read-models/summary/rebuild' });
    expect(res.statusCode).toBe(202);
    expect(rebuildResponseSchema.parse(res.json())).toEqual({ name: 'summary', group: 'projector', status: 'rebuilding' });
    await caughtUp(projector);
    expect(await snapshot(app, ids)).toEqual(before);

    expect((await app.inject({ method: 'POST', url: '/admin/read-models/nope/rebuild' })).statusCode).toBe(404);
    await app.close();
    await projector.stop();
  });

  it('answers 409 to a rebuild asked for while another one runs', async () => {
    const projector = await start();
    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool, projectors: [projector] }));
    const [a, b] = await Promise.all([app.inject({ method: 'POST', url: '/admin/read-models/summary/rebuild' }), app.inject({ method: 'POST', url: '/admin/read-models/summary/rebuild' })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 409]);
    await app.close();
    await projector.stop();
  });
});

// ------------------------------------------------------- a second read model

describe('a second read model through a new consumer group', () => {
  it('replays all of history from the start of the Stream, without touching the first read model or the write side', async () => {
    // One app for every read, closed at the end of the test.
    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool }));
    const stats = (id: string) => app.inject({ method: 'GET', url: `/customers/${id}/stats` });
    const first = await start();
    await placeHistory('ada'); // three orders of 1000 each
    await placeHistory('ada'); // three more
    await placeHistory('grace');
    await caughtUp(first);

    const streamLength = await rd.redis.xlen(rd.stream);
    const summaryBefore = await db.pool.query('SELECT * FROM order_summary ORDER BY order_id');
    const groupBefore = await groupBacklog(rd.redis, rd.stream, 'projector');
    expect((await stats('ada')).statusCode).toBe(404); // the new read model does not exist yet

    const analytics = await start(analyticsModel, 'analytics'); // a new consumer group, created at the start
    await caughtUp(analytics);

    expect(customerStatsSchema.parse((await stats('ada')).json())).toEqual({ customerId: 'ada', ordersPlaced: 6, totalPlacedCents: 6000 });
    expect(customerStatsSchema.parse((await stats('grace')).json())).toEqual({ customerId: 'grace', ordersPlaced: 3, totalPlacedCents: 3000 });
    // The write side and the first read model are as they were.
    expect(await rd.redis.xlen(rd.stream)).toBe(streamLength);
    expect((await db.pool.query('SELECT * FROM order_summary ORDER BY order_id')).rows).toEqual(summaryBefore.rows);
    expect(await groupBacklog(rd.redis, rd.stream, 'projector')).toEqual(groupBefore);
    await app.close();
    await first.stop();
    await analytics.stop();
  });

  it('counts an order once however often its event is delivered', async () => {
    const analytics = await start(analyticsModel, 'analytics-dup');
    const placed = orderPlaced({ payload: { customerId: 'dup-customer', lines: [{ sku: 'SKU-WIDGET', qty: 1, unitPriceCents: 700 }], totalCents: 700, simulate: 'success' } });
    await publish(placed);
    await publish(placed); // the same version again
    await publish(stockReserved(placed.streamId));
    await caughtUp(analytics);
    const row = (await db.pool.query('SELECT orders_placed::int AS n, total_placed_cents::int AS cents FROM customer_stats WHERE customer_id = $1', ['dup-customer'])).rows[0];
    expect(row).toEqual({ n: 1, cents: 700 });
    await analytics.stop();
  });

  it('is rebuilt on its own: the first read model is not emptied by it', async () => {
    const first = await start();
    const analytics = await start(analyticsModel, 'analytics-rebuild');
    await placeHistory('rebuilt-customer');
    await caughtUp(first);
    await caughtUp(analytics);
    const stats = async () => (await db.pool.query('SELECT orders_placed::int AS n FROM customer_stats WHERE customer_id = $1', ['rebuilt-customer'])).rows[0]?.n;
    expect(await stats()).toBe(3);
    const summaries = await rows('order_summary');

    await db.pool.query(`UPDATE customer_stats SET orders_placed = 99 WHERE customer_id = 'rebuilt-customer'`); // drift the rebuild must repair
    await analytics.rebuild();
    await caughtUp(analytics);
    expect(await stats()).toBe(3);
    expect(await rows('order_summary')).toBe(summaries); // untouched
    await first.stop();
    await analytics.stop();
  });
});

// ------------------------------------------------------------------ gaps

describe('a gap in a stream of versions', () => {
  it('halts the projector, with an alert, instead of skipping an event; later events wait', async () => {
    const errors: unknown[] = [];
    const projector = await start(summaryModel, 'projector-gap', errors);
    const broken = randomUUID();
    await publish(orderPlaced({}, broken)); // version 1
    await publish(orderPlaced({ version: 3, type: 'StockReserved', payload: { reservationId: randomUUID() } }, broken)); // 2 is missing
    const later = randomUUID();
    await publish(orderPlaced({}, later));

    await expect(projector.done).rejects.toBeInstanceOf(GapError);
    expect(projector.halted()).toBeInstanceOf(GapError);
    expect(errors.some((e) => e instanceof GapError)).toBe(true); // the alert
    const version = (await db.pool.query('SELECT version FROM order_summary WHERE order_id = $1', [broken])).rows[0].version;
    expect(version).toBe(1); // the gap was not applied
    expect((await db.pool.query('SELECT 1 FROM order_summary WHERE order_id = $1', [later])).rowCount).toBe(0); // and nothing went past it

    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool, projectors: [projector] }));
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(503);
    expect(haltedHealthResponseSchema.parse(health.json())).toMatchObject({ status: 'halted', service: 'projector-service' });
    const status = readModelsResponseSchema.parse((await app.inject({ method: 'GET', url: '/admin/read-models' })).json()).readModels[0]!;
    expect(status).toMatchObject({ state: 'halted', group: 'projector-gap' });
    expect(status.reason).toContain('Gap in stream');
    await app.close();
  });
});

describe('the health check of a projector', () => {
  it('is ok while the read models run', async () => {
    const projector = await start(summaryModel, 'projector-ok');
    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool, projectors: [projector] }));
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', service: 'projector-service' });
    await app.close();
    await projector.stop();
  });

  it('answers 503 while the database is away for longer than the limit, then recovers by itself with nothing lost or applied twice', async () => {
    const stream = `${rd.stream}.outage`;
    const database = outage(db.pool);
    const projector = await startProjector({ pool: database.pool, redis: rd.connect(), stream, group: 'projector', consumer: 't', blockMs: 50, retryDelayMs: 20, stuckAfterMs: 200 });
    running.push(projector);
    const app = await createTestApp(buildApp({ serviceName: 'projector-service', pool: db.pool, projectors: [projector] }));
    const health = () => app.inject({ method: 'GET', url: '/health' });

    database.down = true;
    const orderId = randomUUID();
    await publishEvent(rd.redis, stream, orderPlaced({}, orderId));
    await publishEvent(rd.redis, stream, stockReserved(orderId));
    const res = await waitFor(async () => {
      const r = await health();
      return r.statusCode === 503 && r;
    });
    expect(stuckHealthResponseSchema.parse(res.json())).toMatchObject({ service: 'projector-service', reason: expect.stringMatching(/^summary: stuck on entry .*ECONNREFUSED/) });

    database.down = false;
    await caughtUp(projector);
    await waitFor(async () => (await health()).statusCode === 200);
    const timeline = orderTimelineSchema.parse((await app.inject({ method: 'GET', url: `/orders/${orderId}/timeline` })).json());
    expect(timeline.entries.map((e) => e.version)).toEqual([1, 2]);
    await app.close();
    await projector.stop();
    await rd.redis.del(stream);
  });
});

describe('rebuilding a read model that halted', () => {
  it('clears the halt, replays what is before the gap, and halts again at the gap, which is in the Stream for good', async () => {
    const stream = `${rd.stream}.halted`; // its own Stream: the gap stays in it for good
    const projector = await start(summaryModel, 'projector', [], stream);
    const fine = randomUUID();
    await publishEvent(rd.redis, stream, orderPlaced({}, fine));
    const broken = randomUUID();
    await publishEvent(rd.redis, stream, orderPlaced({}, broken));
    await publishEvent(rd.redis, stream, orderPlaced({ version: 3, type: 'StockReserved', payload: { reservationId: randomUUID() } }, broken));
    await expect(projector.done).rejects.toBeInstanceOf(GapError);
    expect(projector.halted()).toBeDefined();

    await db.pool.query('DELETE FROM order_summary'); // drift to repair
    await projector.rebuild(); // it is not refused because the consumer is already down
    await expect(projector.done).rejects.toBeInstanceOf(GapError); // the replay reaches the same gap
    expect((await db.pool.query('SELECT 1 FROM order_summary WHERE order_id = $1', [fine])).rowCount).toBe(1); // what was before it is back
    expect((await db.pool.query('SELECT version FROM order_summary WHERE order_id = $1', [broken])).rows[0].version).toBe(1);
    await projector.stop();
    await rd.redis.del(stream);
  });
});

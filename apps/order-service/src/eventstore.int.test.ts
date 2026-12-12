import { withTransaction } from '@dop/db';
import { createTestDb, type TestDb } from '@dop/testing';
import { testUrls } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendEvents, ConcurrencyError, readStream } from './eventstore';
import { orderMigrations } from './migrations';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb(testUrls.orders, orderMigrations());
});
afterAll(() => db.drop());

const meta = { actor: { kind: 'customer' as const, id: 'c1' }, correlationId: 'corr-1', causationId: 'key-1' };
const draft = (n = 1) => ({ type: 'OrderPlaced', payload: { n } });
const count = async (table: string) => Number((await db.pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);

describe('event store', () => {
  it('appends events with the standard envelope and one stream outbox row per event', async () => {
    const written = await withTransaction(db.pool, (c) =>
      appendEvents(c, { streamId: 's-envelope', expectedVersion: 0, events: [draft(1), draft(2)], ...meta }),
    );
    expect(written.map((e) => e.version)).toEqual([1, 2]);
    expect(written[0]).toMatchObject({
      schemaVersion: 1,
      type: 'OrderPlaced',
      streamId: 's-envelope',
      correlationId: 'corr-1',
      causationId: 'key-1',
      actor: { kind: 'customer', id: 'c1' },
    });
    expect(written[0]!.eventId).toMatch(/^[0-9a-f-]{36}$/);
    expect(await readStream(db.pool, 's-envelope')).toEqual(written);

    const outbox = await db.pool.query(
      "SELECT destination, routing_key, message FROM outbox WHERE message->>'streamId' = 's-envelope' ORDER BY id",
    );
    expect(outbox.rows.map((r) => [r.destination, r.routing_key])).toEqual([
      ['stream', 'orders.events'],
      ['stream', 'orders.events'],
    ]);
    expect(outbox.rows.map((r) => r.message.eventId)).toEqual(written.map((e) => e.eventId));
  });

  it('commits events and outbox rows atomically: a rollback leaves neither', async () => {
    const eventsBefore = await count('events');
    const outboxBefore = await count('outbox');
    await expect(
      withTransaction(db.pool, async (c) => {
        await appendEvents(c, { streamId: 's-rollback', expectedVersion: 0, events: [draft()], ...meta });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await count('events')).toBe(eventsBefore);
    expect(await count('outbox')).toBe(outboxBefore);
  });

  it('rejects an append with a stale expected version and writes nothing', async () => {
    await withTransaction(db.pool, (c) =>
      appendEvents(c, { streamId: 's-stale', expectedVersion: 0, events: [draft()], ...meta }),
    );
    const outboxBefore = await count('outbox');
    await expect(
      withTransaction(db.pool, (c) =>
        appendEvents(c, { streamId: 's-stale', expectedVersion: 0, events: [draft()], ...meta }),
      ),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect((await readStream(db.pool, 's-stale')).length).toBe(1);
    expect(await count('outbox')).toBe(outboxBefore);
  });

  it('rejects an expected version ahead of the stream (no gaps)', async () => {
    await expect(
      withTransaction(db.pool, (c) =>
        appendEvents(c, { streamId: 's-ahead', expectedVersion: 3, events: [draft()], ...meta }),
      ),
    ).rejects.toBeInstanceOf(ConcurrencyError);
  });

  it('lets exactly one of two concurrent appends win', async () => {
    const attempt = () =>
      withTransaction(db.pool, (c) =>
        appendEvents(c, { streamId: 's-race', expectedVersion: 0, events: [draft()], ...meta }),
      );
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ConcurrencyError);
    expect((await readStream(db.pool, 's-race')).length).toBe(1);
  });
});

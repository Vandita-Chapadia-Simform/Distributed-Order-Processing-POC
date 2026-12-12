import { createTestDb, testUrls, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inboxMigration, processOnce } from './index';

let db: TestDb;
beforeAll(async () => {
  db = await createTestDb(testUrls.inventory, [inboxMigration, { name: '0001_t', sql: 'CREATE TABLE effects (n int)' }]);
});
afterAll(() => db.drop());

const effects = async () => Number((await db.pool.query('SELECT count(*) FROM effects')).rows[0].count);
const bump = async (c: { query: (q: string) => Promise<unknown> }) => void (await c.query('INSERT INTO effects VALUES (1)'));

describe('processOnce', () => {
  it('runs the work once per message id and acknowledges duplicates silently', async () => {
    expect(await processOnce(db.pool, 'c', 'm1', bump)).toBe('processed');
    expect(await processOnce(db.pool, 'c', 'm1', bump)).toBe('duplicate');
    expect(await effects()).toBe(1);
  });

  it('keeps separate consumers and separate message ids independent', async () => {
    await processOnce(db.pool, 'other', 'm1', bump);
    await processOnce(db.pool, 'c', 'm2', bump);
    expect(await effects()).toBe(3);
  });

  it('records the message in the same transaction as the work: a failure leaves no inbox row', async () => {
    await expect(processOnce(db.pool, 'c', 'm3', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await processOnce(db.pool, 'c', 'm3', bump)).toBe('processed');
  });

  it('absorbs concurrent deliveries of the same message', async () => {
    const results = await Promise.all([1, 2, 3].map(() => processOnce(db.pool, 'c', 'm4', bump)));
    expect(results.filter((r) => r === 'processed')).toHaveLength(1);
  });
});

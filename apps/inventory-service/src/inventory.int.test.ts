import { randomUUID } from 'node:crypto';
import {
  commitStockSchema,
  outOfStockReplySchema,
  releaseStockSchema,
  reserveStockSchema,
  routingKeys,
  stockCommittedReplySchema,
  stockReleasedReplySchema,
  stockReservedReplySchema,
  type CommitStock,
  type ReleaseStock,
  type ReserveStock,
} from '@dop/contracts';
import { connectRabbit, declareTopology, deleteTopology, publishMessage, retryQueueName, systemTopology, deadLetterQueueName, type Rabbit } from '@dop/messaging';
import { createTestDb, testPrefix, testUrls, waitFor, type TestDb } from '@dop/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inventoryMigrations } from './migrations';
import { startInventory, type RunningInventory } from './inventory';

let db: TestDb;
let rabbit: Rabbit;
let inventory: RunningInventory;
const topo = systemTopology({ prefix: testPrefix(), retryDelaysMs: [100, 150, 200] });

interface Reply {
  key: string;
  body: { orderId: string; payload: { missingLines: { available: number }[] } };
}
/** Every reply that reached order.replies, in arrival order. */
const replies: Reply[] = [];

beforeAll(async () => {
  db = await createTestDb(testUrls.inventory, inventoryMigrations());
  // Fault injection that touches one order only: a trigger fails inserts for orders listed in
  // injected_faults, and counts every failed attempt in a sequence (which survives the rollback).
  await db.pool.query(`
    CREATE TABLE injected_faults (order_id uuid PRIMARY KEY);
    CREATE SEQUENCE fault_hits;
    CREATE FUNCTION fail_injected() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM injected_faults WHERE order_id = NEW.order_id) THEN
        PERFORM nextval('fault_hits');
        RAISE EXCEPTION 'injected fault';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER inject_fault BEFORE INSERT ON reservations FOR EACH ROW EXECUTE FUNCTION fail_injected();
  `);
  rabbit = await connectRabbit(testUrls.rabbit);
  await declareTopology(rabbit.channel, topo.spec);
  await rabbit.channel.consume(
    topo.queues.orderReplies,
    (m) => m && replies.push({ key: m.fields.routingKey, body: JSON.parse(m.content.toString()) }),
    { noAck: true },
  );
  inventory = await startInventory({ pool: db.pool, rabbit: await connectRabbit(testUrls.rabbit), topology: topo, relayPollMs: 20 });
});
afterAll(async () => {
  await inventory.stop();
  await deleteTopology(rabbit.channel, topo.spec);
  await rabbit.close();
  await db.drop();
});

function command(lines: ReserveStock['payload']['lines'], over: Partial<ReserveStock> = {}): ReserveStock {
  const orderId = randomUUID();
  return reserveStockSchema.parse({
    messageId: randomUUID(),
    schemaVersion: 1,
    type: 'ReserveStock',
    orderId,
    correlationId: orderId,
    causationId: randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: { kind: 'system', id: 'order-service' },
    payload: { lines },
    ...over,
  });
}

function commitCommand(orderId: string, reservationId: string, over: Partial<CommitStock> = {}): CommitStock {
  return commitStockSchema.parse({
    messageId: randomUUID(),
    schemaVersion: 1,
    type: 'CommitStock',
    orderId,
    correlationId: orderId,
    causationId: randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: { kind: 'system', id: 'order-service' },
    payload: { reservationId },
    ...over,
  });
}

function releaseCommand(orderId: string, reservationId: string, over: Partial<ReleaseStock> = {}): ReleaseStock {
  return releaseStockSchema.parse({
    messageId: randomUUID(),
    schemaVersion: 1,
    type: 'ReleaseStock',
    orderId,
    correlationId: orderId,
    causationId: randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: { kind: 'system', id: 'order-service' },
    payload: { reservationId },
    ...over,
  });
}

const sendRelease = (c: ReleaseStock) => publishMessage(rabbit.channel, topo.exchanges.commands, routingKeys.releaseStock, c);

/** Wait for a command to end up in the commands queue's DLQ. */
const deadLetter = (messageId: string) => {
  const dlq = deadLetterQueueName(topo.queues.inventoryCommands);
  return waitFor(async () => {
    for (;;) {
      const m = await rabbit.channel.get(dlq, { noAck: true });
      if (!m) return undefined;
      if (JSON.parse(m.content.toString()).messageId === messageId) return m;
    }
  }, 5000, 20);
};

const sendCommit = (c: CommitStock) => publishMessage(rabbit.channel, topo.exchanges.commands, routingKeys.commitStock, c);

/** Reserve stock for a new order and return what the order needs to commit it. */
async function reserved(lines: ReserveStock['payload']['lines']) {
  const c = command(lines);
  await send(c);
  const r = stockReservedReplySchema.parse((await replyFor(c.orderId)).body);
  return { orderId: c.orderId, reservationId: r.payload.reservationId };
}

const send = (c: ReserveStock) => publishMessage(rabbit.channel, topo.exchanges.commands, routingKeys.reserveStock, c);
const repliesTo = (orderId: string) => replies.filter((r) => r.body.orderId === orderId);

/** The nth reply to an order (the first by default). */
const replyFor = (orderId: string, nth = 1): Promise<Reply> =>
  waitFor(async () => repliesTo(orderId)[nth - 1]);

/**
 * Wait until everything sent so far has been handled and its replies have arrived: commands are
 * handled one at a time and replies leave in order, so the reply to a fresh command comes last.
 */
async function settled(): Promise<void> {
  const c = command([{ sku: await sku(1), qty: 1 }]);
  await send(c);
  await replyFor(c.orderId);
}

/** A new SKU with its own stock, so no test depends on another test's reservations. */
async function sku(onHand: number): Promise<string> {
  const id = `T-${randomUUID()}`;
  await db.pool.query('INSERT INTO stock (sku, on_hand, reserved) VALUES ($1, $2, 0)', [id, onHand]);
  return id;
}

const stockOf = async (id: string) => (await db.pool.query('SELECT on_hand, reserved FROM stock WHERE sku = $1', [id])).rows[0];
const reservationCount = async (orderId: string) =>
  Number((await db.pool.query('SELECT count(*) FROM reservations WHERE order_id = $1', [orderId])).rows[0].count);

const injectFault = (orderId: string) => db.pool.query('INSERT INTO injected_faults VALUES ($1)', [orderId]);
const clearFault = (orderId: string) => db.pool.query('DELETE FROM injected_faults WHERE order_id = $1', [orderId]);
const faultHits = async () => Number((await db.pool.query('SELECT CASE WHEN is_called THEN last_value ELSE 0 END AS n FROM fault_hits')).rows[0].n);

describe('seed data', () => {
  it('starts with a sold-out SKU and a low-stock SKU for the demo', async () => {
    expect(await stockOf('SKU-SOLDOUT')).toEqual({ on_hand: 0, reserved: 0 });
    expect(await stockOf('SKU-RARE')).toEqual({ on_hand: 3, reserved: 0 });
  });
});

describe('reserving stock', () => {
  it('reserves every line and replies StockReserved', async () => {
    const [a, b] = [await sku(10), await sku(10)];
    const c = command([{ sku: a, qty: 2 }, { sku: b, qty: 1 }]);
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(routingKeys.stockReserved);
    const parsed = stockReservedReplySchema.parse(reply.body);
    expect(parsed).toMatchObject({
      orderId: c.orderId,
      correlationId: c.correlationId,
      causationId: c.messageId,
      actor: { kind: 'system', id: 'inventory-service' },
    });
    expect(await stockOf(a)).toEqual({ on_hand: 10, reserved: 2 });
    expect(await stockOf(b)).toEqual({ on_hand: 10, reserved: 1 });
    const row = (await db.pool.query('SELECT reservation_id FROM reservations WHERE order_id = $1', [c.orderId])).rows[0];
    expect(row.reservation_id).toBe(parsed.payload.reservationId);
  });

  it('replies OutOfStock listing the missing line for a zero-stock SKU and reserves nothing', async () => {
    const soldOut = await sku(0);
    const c = command([{ sku: soldOut, qty: 1 }]);
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(routingKeys.outOfStock);
    expect(outOfStockReplySchema.parse(reply.body).payload.missingLines).toEqual([{ sku: soldOut, requested: 1, available: 0 }]);
    expect(await stockOf(soldOut)).toEqual({ on_hand: 0, reserved: 0 });
    expect(await reservationCount(c.orderId)).toBe(0);
  });

  it('is all-or-nothing: one short line means no line is reserved', async () => {
    const [plenty, soldOut] = [await sku(10), await sku(0)];
    const c = command([{ sku: plenty, qty: 5 }, { sku: soldOut, qty: 2 }]);
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(routingKeys.outOfStock);
    expect(outOfStockReplySchema.parse(reply.body).payload.missingLines).toEqual([{ sku: soldOut, requested: 2, available: 0 }]);
    expect(await stockOf(plenty)).toEqual({ on_hand: 10, reserved: 0 });
  });

  it('adds up repeated lines of the same SKU instead of reserving each against the full stock', async () => {
    const widget = await sku(100);
    const small = command([{ sku: widget, qty: 2 }, { sku: widget, qty: 3 }]);
    await send(small);
    expect((await replyFor(small.orderId)).key).toBe(routingKeys.stockReserved);
    expect((await stockOf(widget)).reserved).toBe(5);

    const tooMany = command([{ sku: widget, qty: 60 }, { sku: widget, qty: 60 }]);
    await send(tooMany);
    const reply = await replyFor(tooMany.orderId);
    expect(reply.key).toBe(routingKeys.outOfStock); // not a constraint failure ending in the DLQ
    expect(outOfStockReplySchema.parse(reply.body).payload.missingLines).toEqual([{ sku: widget, requested: 120, available: 95 }]);
  });

  it('treats a SKU unknown to inventory as having nothing available', async () => {
    const c = command([{ sku: 'SKU-UNHEARD-OF', qty: 1 }]);
    await send(c);
    const reply = await replyFor(c.orderId);
    expect(outOfStockReplySchema.parse(reply.body).payload.missingLines).toEqual([{ sku: 'SKU-UNHEARD-OF', requested: 1, available: 0 }]);
  });

  it('lets a low-stock SKU be reserved until it is exhausted', async () => {
    const rare = await sku(3);
    const outcome = async (qty: number) => {
      const c = command([{ sku: rare, qty }]);
      await send(c);
      const r = await replyFor(c.orderId);
      return r.key === routingKeys.stockReserved ? 'reserved' : `short:${r.body.payload.missingLines[0]?.available}`;
    };
    expect(await outcome(2)).toBe('reserved'); // 3 -> 1 left
    expect(await outcome(2)).toBe('short:1');
    expect(await outcome(1)).toBe('reserved'); // 0 left
    expect(await outcome(1)).toBe('short:0');
    expect(await stockOf(rare)).toEqual({ on_hand: 3, reserved: 3 });
  });
});

describe('committing stock', () => {
  it('moves the reserved stock out of on-hand and replies StockCommitted', async () => {
    const widget = await sku(10);
    const { orderId, reservationId } = await reserved([{ sku: widget, qty: 4 }]);
    const c = commitCommand(orderId, reservationId);
    await sendCommit(c);
    const reply = await replyFor(orderId, 2);
    expect(reply.key).toBe(routingKeys.stockCommitted);
    expect(stockCommittedReplySchema.parse(reply.body)).toMatchObject({
      orderId,
      causationId: c.messageId,
      actor: { kind: 'system', id: 'inventory-service' },
      payload: { reservationId },
    });
    expect(await stockOf(widget)).toEqual({ on_hand: 6, reserved: 0 });
    expect((await db.pool.query('SELECT status FROM reservations WHERE order_id = $1', [orderId])).rows[0].status).toBe('committed');
  });

  it('commits once under a duplicate command, and answers a resent commit without taking more stock', async () => {
    const widget = await sku(10);
    const { orderId, reservationId } = await reserved([{ sku: widget, qty: 4 }]);
    const c = commitCommand(orderId, reservationId);
    await sendCommit(c);
    await sendCommit(c); // same messageId: the inbox absorbs it
    await sendCommit(commitCommand(orderId, reservationId)); // new messageId: already committed, answer again
    await settled();
    expect(await stockOf(widget)).toEqual({ on_hand: 6, reserved: 0 });
    expect(repliesTo(orderId).map((r) => r.key)).toEqual([routingKeys.stockReserved, routingKeys.stockCommitted, routingKeys.stockCommitted]);
  });

  it('commits every line of the reservation', async () => {
    const [a, b] = [await sku(5), await sku(5)];
    const { orderId, reservationId } = await reserved([{ sku: a, qty: 2 }, { sku: b, qty: 3 }]);
    await sendCommit(commitCommand(orderId, reservationId));
    await replyFor(orderId, 2);
    expect(await stockOf(a)).toEqual({ on_hand: 3, reserved: 0 });
    expect(await stockOf(b)).toEqual({ on_hand: 2, reserved: 0 });
  });

  it('refuses to commit another order\'s reservation, changing nothing', async () => {
    const widget = await sku(10);
    const { reservationId } = await reserved([{ sku: widget, qty: 4 }]);
    const stranger = randomUUID();
    const c = commitCommand(stranger, reservationId);
    await sendCommit(c);
    const dlq = deadLetterQueueName(topo.queues.inventoryCommands);
    await waitFor(async () => {
      for (;;) {
        const m = await rabbit.channel.get(dlq, { noAck: true });
        if (!m) return undefined;
        if (JSON.parse(m.content.toString()).messageId === c.messageId) return m;
      }
    }, 5000, 20);
    expect(await stockOf(widget)).toEqual({ on_hand: 10, reserved: 4 });
    expect(repliesTo(stranger)).toEqual([]);
  });

  it('dead-letters a commit for a reservation that does not exist, changing nothing', async () => {
    const orderId = randomUUID();
    const c = commitCommand(orderId, randomUUID());
    await sendCommit(c);
    const dlq = deadLetterQueueName(topo.queues.inventoryCommands);
    const dead = await waitFor(async () => {
      for (;;) {
        const m = await rabbit.channel.get(dlq, { noAck: true });
        if (!m) return undefined;
        if (JSON.parse(m.content.toString()).messageId === c.messageId) return m;
      }
    }, 5000, 20);
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'inventory-service' });
    expect(repliesTo(orderId)).toEqual([]);
  });
});

describe('releasing stock', () => {
  it('makes the reserved stock available again and replies StockReleased', async () => {
    const widget = await sku(10);
    const { orderId, reservationId } = await reserved([{ sku: widget, qty: 10 }]);
    const c = releaseCommand(orderId, reservationId);
    await sendRelease(c);
    const reply = await replyFor(orderId, 2);
    expect(reply.key).toBe(routingKeys.stockReleased);
    expect(stockReleasedReplySchema.parse(reply.body)).toMatchObject({
      orderId,
      causationId: c.messageId,
      actor: { kind: 'system', id: 'inventory-service' },
      payload: { reservationId },
    });
    expect(await stockOf(widget)).toEqual({ on_hand: 10, reserved: 0 });
    expect((await db.pool.query('SELECT status FROM reservations WHERE order_id = $1', [orderId])).rows[0].status).toBe('released');

    const again = command([{ sku: widget, qty: 10 }]); // all of it, which only fits because the release returned it
    await send(again);
    expect((await replyFor(again.orderId)).key).toBe(routingKeys.stockReserved);
  });

  it('releases once under a duplicate command, and answers a resent release without returning more stock', async () => {
    const widget = await sku(10);
    const other = command([{ sku: widget, qty: 3 }]); // a second order that keeps holding stock
    await send(other);
    await replyFor(other.orderId);
    const { orderId, reservationId } = await reserved([{ sku: widget, qty: 4 }]);
    const c = releaseCommand(orderId, reservationId);
    await sendRelease(c);
    await sendRelease(c); // same messageId: the inbox absorbs it
    await sendRelease(releaseCommand(orderId, reservationId)); // new messageId: already released, answer again
    await settled();
    expect(await stockOf(widget)).toEqual({ on_hand: 10, reserved: 3 });
    expect(repliesTo(orderId).map((r) => r.key)).toEqual([routingKeys.stockReserved, routingKeys.stockReleased, routingKeys.stockReleased]);
  });

  it('dead-letters a release for a reservation that does not exist, with no reply', async () => {
    const orderId = randomUUID();
    const c = releaseCommand(orderId, randomUUID());
    await sendRelease(c);
    const dead = await deadLetter(c.messageId);
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'inventory-service', 'x-attempt': 4 });
    expect(repliesTo(orderId)).toEqual([]);
  });

  it('releases a committed reservation too, returning the stock to on-hand, and replies StockReleased', async () => {
    const widget = await sku(10);
    const { orderId, reservationId } = await reserved([{ sku: widget, qty: 4 }]);
    await sendCommit(commitCommand(orderId, reservationId));
    await replyFor(orderId, 2);
    expect(await stockOf(widget)).toEqual({ on_hand: 6, reserved: 0 });

    const c = releaseCommand(orderId, reservationId);
    await sendRelease(c);
    const reply = await replyFor(orderId, 3);
    expect(reply.key).toBe(routingKeys.stockReleased);
    expect(stockReleasedReplySchema.parse(reply.body)).toMatchObject({ causationId: c.messageId, payload: { reservationId } });
    expect(await stockOf(widget)).toEqual({ on_hand: 10, reserved: 0 });
    expect((await db.pool.query('SELECT status FROM reservations WHERE order_id = $1', [orderId])).rows[0].status).toBe('released');
  });

  it('returns committed stock once under a duplicate or resent release', async () => {
    const widget = await sku(10);
    const { orderId, reservationId } = await reserved([{ sku: widget, qty: 4 }]);
    await sendCommit(commitCommand(orderId, reservationId));
    await replyFor(orderId, 2);
    const c = releaseCommand(orderId, reservationId);
    await sendRelease(c);
    await sendRelease(c);
    await sendRelease(releaseCommand(orderId, reservationId));
    await replyFor(orderId, 4); // the duplicate is absorbed; the resent command is answered again
    await settled();
    expect(await stockOf(widget)).toEqual({ on_hand: 10, reserved: 0 });
  });

  it('does not commit a reservation that was released', async () => {
    const widget = await sku(10);
    const { orderId, reservationId } = await reserved([{ sku: widget, qty: 4 }]);
    await sendRelease(releaseCommand(orderId, reservationId));
    await replyFor(orderId, 2);
    const c = commitCommand(orderId, reservationId);
    await sendCommit(c);
    await deadLetter(c.messageId);
    expect(await stockOf(widget)).toEqual({ on_hand: 10, reserved: 0 });
  });
});

describe('duplicates', () => {
  it('has no second effect when the same command is delivered twice', async () => {
    const widget = await sku(10);
    const c = command([{ sku: widget, qty: 3 }]);
    await send(c);
    await send(c);
    await settled(); // the duplicate was handled before this returns
    expect(repliesTo(c.orderId)).toHaveLength(1); // no second reply
    expect((await stockOf(widget)).reserved).toBe(3);
    expect(await reservationCount(c.orderId)).toBe(1);
  });

  it('answers a resent command for an order that already holds a reservation with the same reservation', async () => {
    const widget = await sku(10);
    const first = command([{ sku: widget, qty: 1 }]);
    await send(first);
    const r1 = stockReservedReplySchema.parse((await replyFor(first.orderId)).body);
    const resend = command([{ sku: widget, qty: 1 }], { orderId: first.orderId, correlationId: first.orderId });
    await send(resend);
    const r2 = stockReservedReplySchema.parse((await replyFor(first.orderId, 2)).body);
    expect(r2.payload.reservationId).toBe(r1.payload.reservationId);
    expect((await stockOf(widget)).reserved).toBe(1);
  });
});

describe('failures', () => {
  it('retries a transient failure and completes once the fault clears, reserving once', async () => {
    const gadget = await sku(10);
    const c = command([{ sku: gadget, qty: 1 }]);
    await injectFault(c.orderId);
    const hitsBefore = await faultHits();
    await send(c);
    await waitFor(async () => (await faultHits()) > hitsBefore, 5000, 5); // at least one failed attempt
    await clearFault(c.orderId);
    const reply = await replyFor(c.orderId);
    expect(reply.key).toBe(routingKeys.stockReserved);
    expect((await stockOf(gadget)).reserved).toBe(1);
    expect(await reservationCount(c.orderId)).toBe(1);
  });

  it('dead-letters a command that keeps failing, naming the service', async () => {
    const gadget = await sku(10);
    const c = command([{ sku: gadget, qty: 1 }]);
    await injectFault(c.orderId);
    await send(c);
    const dlq = deadLetterQueueName(topo.queues.inventoryCommands);
    const dead = await waitFor(async () => {
      for (;;) {
        const m = await rabbit.channel.get(dlq, { noAck: true });
        if (!m) return undefined;
        if (JSON.parse(m.content.toString()).messageId === c.messageId) return m;
      }
    }, 5000, 20);
    await clearFault(c.orderId);
    expect(dead.properties.headers).toMatchObject({ 'x-failed-service': 'inventory-service', 'x-attempt': 4 });
    expect((await db.pool.query('SELECT 1 FROM inbox WHERE message_id = $1', [c.messageId])).rowCount).toBe(0);
    expect(await stockOf(gadget)).toEqual({ on_hand: 10, reserved: 0 });
  });
});

describe('messages it cannot read', () => {
  const unreadable: [string, (c: ReserveStock) => object, string | RegExp][] = [
    ['a payload of the wrong shape', (c) => ({ ...c, payload: { lines: 'none' } }), /^invalid message: payload\.lines/],
    ['a type no inventory command has', (c) => ({ ...c, type: 'ShipStock' }), 'unknown message type "ShipStock"'],
    ['a schema version it cannot read', (c) => ({ ...c, schemaVersion: 2 }), 'unsupported schemaVersion 2'],
  ];

  it.each(unreadable)('sends %s straight to the DLQ, untried and unanswered, with its failure context', async (_name, make, reason) => {
    const c = command([{ sku: await sku(5), qty: 1 }]);
    const bad = make(c) as ReserveStock;
    await publishMessage(rabbit.channel, topo.exchanges.commands, routingKeys.reserveStock, bad);

    const dead = await deadLetter(c.messageId);
    expect(dead.properties.headers).toMatchObject({
      'x-attempt': 1,
      'x-failed-service': 'inventory-service',
      'x-original-queue': topo.queues.inventoryCommands,
    });
    expect(String(dead.properties.headers!['x-failure-reason'])).toMatch(reason instanceof RegExp ? reason : new RegExp(`^${reason}$`));
    expect(Date.parse(dead.properties.headers!['x-failed-at'])).not.toBeNaN();
    expect(JSON.parse(dead.content.toString())).toEqual(bad); // the original body, so it can be replayed
    expect(repliesTo(c.orderId)).toEqual([]);
    for (let tier = 1; tier <= 3; tier++) expect((await rabbit.channel.checkQueue(retryQueueName(topo.queues.inventoryCommands, tier))).messageCount).toBe(0);
  });
});

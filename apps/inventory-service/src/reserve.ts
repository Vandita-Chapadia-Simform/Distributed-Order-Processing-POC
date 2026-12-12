import { randomUUID } from 'node:crypto';
import {
  EVENT_SCHEMA_VERSION,
  routingKeys,
  type MessageEnvelope,
  type MissingLine,
  type ReserveStock,
} from '@dop/contracts';
import type { PoolClient } from '@dop/db';
import { enqueue } from '@dop/outbox';

const SERVICE = 'inventory-service';

type ReplyBody =
  | { type: 'StockReserved'; payload: { reservationId: string } }
  | { type: 'OutOfStock'; payload: { missingLines: MissingLine[] } };

const replyRoutingKeys = { StockReserved: routingKeys.stockReserved, OutOfStock: routingKeys.outOfStock } as const;

/** The outbox row for a reply to a command; the type decides the routing key, so the two cannot disagree. */
function replyRow(command: ReserveStock, { type, payload }: ReplyBody) {
  const message: MessageEnvelope = {
    messageId: randomUUID(),
    schemaVersion: EVENT_SCHEMA_VERSION,
    type,
    orderId: command.orderId,
    correlationId: command.correlationId,
    causationId: command.messageId,
    occurredAt: new Date().toISOString(),
    actor: { kind: 'system', id: SERVICE },
    payload,
  };
  return { destination: 'rabbit', routingKey: replyRoutingKeys[type], message };
}

/**
 * Reserve every line of an order or none, in the caller's transaction, and queue the reply
 * in the outbox. The stock query's ORDER BY ... FOR UPDATE locks rows in SKU order, so concurrent
 * reservations cannot deadlock.
 */
export async function reserveStock(client: PoolClient, command: ReserveStock): Promise<void> {
  const existing = await client.query<{ reservation_id: string }>(
    'SELECT reservation_id FROM reservations WHERE order_id = $1',
    [command.orderId],
  );
  if (existing.rows[0]) {
    // The order already holds a reservation (a resent command): answer again, reserve nothing more.
    // Only reservations are remembered, not out-of-stock answers: this relies on the saga sending one
    // command per order. A resend after a rejection would be judged against today's stock, so the
    // compensation slice (#6) has to settle what a Rejected order's resend means before it can happen.
    await enqueue(client, [replyRow(command, { type: 'StockReserved', payload: { reservationId: existing.rows[0].reservation_id } })]);
    return;
  }

  // Repeated lines of one SKU are one demand: reserving each against the full stock would over-reserve.
  const qtyBySku = new Map<string, number>();
  for (const { sku, qty } of command.payload.lines) qtyBySku.set(sku, (qtyBySku.get(sku) ?? 0) + qty);
  const lines = [...qtyBySku].map(([sku, qty]) => ({ sku, qty }));
  const stock = await client.query<{ sku: string; on_hand: number; reserved: number }>(
    'SELECT sku, on_hand, reserved FROM stock WHERE sku = ANY($1) ORDER BY sku FOR UPDATE',
    [lines.map((l) => l.sku)],
  );
  const available = new Map(stock.rows.map((r) => [r.sku, r.on_hand - r.reserved]));

  const missing: MissingLine[] = lines
    .filter((l) => (available.get(l.sku) ?? 0) < l.qty)
    .map((l) => ({ sku: l.sku, requested: l.qty, available: available.get(l.sku) ?? 0 }));

  if (missing.length > 0) {
    await enqueue(client, [replyRow(command, { type: 'OutOfStock', payload: { missingLines: missing } })]);
    return;
  }

  for (const l of lines) await client.query('UPDATE stock SET reserved = reserved + $2 WHERE sku = $1', [l.sku, l.qty]);
  const reservationId = randomUUID();
  await client.query("INSERT INTO reservations (order_id, reservation_id, status, lines) VALUES ($1, $2, 'reserved', $3)", [
    command.orderId,
    reservationId,
    JSON.stringify(lines),
  ]);
  await enqueue(client, [replyRow(command, { type: 'StockReserved', payload: { reservationId } })]);
}

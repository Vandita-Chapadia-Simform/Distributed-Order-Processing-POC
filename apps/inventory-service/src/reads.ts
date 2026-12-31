import type { ReservationResponse, StockLevel } from '@dop/contracts';
import type { Pool } from '@dop/db';
import type { Reservation } from './reservations';

interface StockRow {
  sku: string;
  on_hand: number;
  reserved: number;
}

const toStockLevel = (r: StockRow): StockLevel => ({ sku: r.sku, onHand: r.on_hand, reserved: r.reserved, available: r.on_hand - r.reserved });

export async function readStock(pool: Pool): Promise<StockLevel[]> {
  const { rows } = await pool.query<StockRow>('SELECT sku, on_hand, reserved FROM stock ORDER BY sku');
  return rows.map(toStockLevel);
}

export async function readStockLevel(pool: Pool, sku: string): Promise<StockLevel | null> {
  const { rows } = await pool.query<StockRow>('SELECT sku, on_hand, reserved FROM stock WHERE sku = $1', [sku]);
  return rows[0] ? toStockLevel(rows[0]) : null;
}

/** The Reservation of an Order; null if it has none (not reserved yet, or out of stock). */
export async function readReservation(pool: Pool, orderId: string): Promise<ReservationResponse | null> {
  const { rows } = await pool.query<Reservation & { reservation_id: string; created_at: Date }>(
    'SELECT order_id, reservation_id, status, lines, created_at FROM reservations WHERE order_id = $1',
    [orderId],
  );
  const r = rows[0];
  return r ? { orderId: r.order_id, reservationId: r.reservation_id, status: r.status, lines: r.lines, createdAt: r.created_at.toISOString() } : null;
}

import type { Migration, Pool, Queryable } from '@dop/db';

export const outboxMigration: Migration = {
  name: '0000_outbox',
  sql: `
    CREATE TABLE outbox (
      id           bigserial PRIMARY KEY,
      destination  text NOT NULL,
      routing_key  text NOT NULL,
      message      jsonb NOT NULL,
      created_at   timestamptz NOT NULL DEFAULT now(),
      published_at timestamptz
    );
    CREATE INDEX outbox_unpublished ON outbox (id) WHERE published_at IS NULL;
  `,
};

export interface OutboxRow {
  destination: string;
  routingKey: string;
  message: unknown;
}

export interface OutboxRecord extends OutboxRow {
  id: number;
}

/** Write rows in the caller's transaction, so they commit atomically with the state change. */
export async function enqueue(db: Queryable, rows: OutboxRow[]): Promise<void> {
  for (const r of rows) {
    await db.query('INSERT INTO outbox (destination, routing_key, message) VALUES ($1, $2, $3)', [
      r.destination,
      r.routingKey,
      JSON.stringify(r.message),
    ]);
  }
}

export type Publisher = (row: OutboxRecord) => Promise<void>;

export interface RelayOptions {
  pool: Pool;
  /** One publisher per destination name. */
  publishers: Record<string, Publisher>;
  pollMs?: number;
  batchSize?: number;
  onError?: (err: unknown) => void;
}

export interface Relay {
  /** One pass: publish pending rows in id order. Returns how many were published. */
  drain(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

/**
 * Polling relay. Rows are claimed with FOR UPDATE SKIP LOCKED and marked published after
 * the publisher succeeds, so delivery is at-least-once. Run exactly one relay per service:
 * a second instance would break per-stream ordering.
 */
export function createRelay({ pool, publishers, pollMs = 200, batchSize = 50, onError = () => undefined }: RelayOptions): Relay {
  async function drain(): Promise<number> {
    const client = await pool.connect();
    let published = 0;
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ id: string; destination: string; routing_key: string; message: unknown }>(
        'SELECT id, destination, routing_key, message FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED',
        [batchSize],
      );
      try {
        for (const r of rows) {
          const publish = publishers[r.destination];
          if (!publish) throw new Error(`No publisher for outbox destination "${r.destination}"`);
          await publish({ id: Number(r.id), destination: r.destination, routingKey: r.routing_key, message: r.message });
          await client.query('UPDATE outbox SET published_at = now() WHERE id = $1', [r.id]);
          published++;
        }
      } finally {
        // Keep the marks of rows already published, even when a later one failed.
        await client.query('COMMIT');
      }
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    return published;
  }

  let timer: NodeJS.Timeout | undefined;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = true;

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      running = drain()
        .catch(onError)
        .finally(schedule);
    }, pollMs);
  }

  return {
    drain,
    start() {
      stopped = false;
      schedule();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
  };
}

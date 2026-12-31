import {
  type ReadModelStatus,
  orderPlacedPayloadSchema,
  type Actor,
  type EventEnvelope,
  type OrderSummary,
  type OrderTimeline,
  type TimelineEntry,
} from '@dop/contracts';
import { withTransaction, type Pool, type PoolClient } from '@dop/db';
import { consume, ensureGroup, type GroupBacklog, groupBacklog, HaltConsumer, openDeadLetters, readEvent, readPayload, resetGroup, watchProgress, type DeadLetters } from '@dop/streams';
import type { Redis } from 'ioredis';

/** Move the summary to `to` only if it is in `from`; any other status stays, and the version always advances. */
function moveFrom(summary: OrderSummary, from: OrderSummary['status'], to: OrderSummary['status'], event: EventEnvelope): OrderSummary {
  return { ...summary, status: summary.status === from ? to : summary.status, version: event.version };
}

/** Fold one event into the order summary. Pure. */
export function applyEvent(summary: OrderSummary | null, event: EventEnvelope): OrderSummary | null {
  switch (event.type) {
    case 'OrderPlaced': {
      const p = readPayload(orderPlacedPayloadSchema, event);
      return {
        orderId: event.streamId,
        status: 'Placed',
        customerId: p.customerId,
        totalCents: p.totalCents,
        lines: p.lines,
        simulate: p.simulate,
        placedAt: event.occurredAt,
        version: event.version,
      };
    }
    // A status only moves from the one it expects: a cancelling order keeps Cancelling while the replies it
    // was waiting for are recorded, and a late payment never changes an order that stopped waiting.
    case 'StockReserved':
      return summary && moveFrom(summary, 'Placed', 'StockReserved', event);
    case 'OrderRejected':
      return summary && moveFrom(summary, 'Placed', 'Rejected', event);
    case 'PaymentSucceeded':
      return summary && moveFrom(summary, 'StockReserved', 'Paid', event);
    case 'OrderConfirmed':
      return summary && moveFrom(summary, 'Paid', 'Confirmed', event);
    case 'PaymentFailed':
      return summary && moveFrom(summary, 'StockReserved', 'ReleasingStock', event);
    // Releasing after a decline ends the order as failed; after a timeout or a cancel, a later event ends it.
    case 'StockReleased':
      return summary && moveFrom(summary, 'ReleasingStock', 'PaymentFailed', event);
    case 'PaymentTimedOut':
      return summary && moveFrom(summary, 'StockReserved', 'Expiring', event);
    case 'OrderExpired':
      return summary && { ...summary, status: 'Expired', version: event.version };
    case 'CancellationRequested':
      return summary && { ...summary, status: 'Cancelling', version: event.version };
    case 'OrderCancelled':
      return summary && { ...summary, status: 'Cancelled', version: event.version };
    default:
      // Not a fact this read model cares about yet: keep it, but advance the version.
      return summary ? { ...summary, version: event.version } : summary;
  }
}

/** One timeline line for an event: what happened, who did it and when. Pure. */
export function toTimelineEntry(event: EventEnvelope): TimelineEntry {
  return { version: event.version, type: event.type, actor: event.actor, occurredAt: event.occurredAt, payload: event.payload };
}

/** A stream is missing an event: applying later ones would corrupt the read model. */
export class GapError extends HaltConsumer {
  constructor(streamId: string, expected: number, got: number) {
    super(`Gap in stream ${streamId}: expected version ${expected}, got ${got}`);
    this.name = 'GapError';
  }
}

interface SummaryRow {
  order_id: string;
  status: OrderSummary['status'];
  customer_id: string;
  total_cents: number;
  lines: OrderSummary['lines'];
  simulate: OrderSummary['simulate'];
  placed_at: Date;
  version: number;
}

export function toSummary(r: SummaryRow): OrderSummary {
  return {
    orderId: r.order_id,
    status: r.status,
    customerId: r.customer_id,
    totalCents: r.total_cents,
    lines: r.lines,
    simulate: r.simulate,
    placedAt: r.placed_at.toISOString(),
    version: r.version,
  };
}

/**
 * Run `apply` and move the stream's checkpoint in `checkpointTable` in ONE transaction. A version already applied
 * is skipped ('duplicate'); a missing version throws GapError, so a read model never skips an event.
 */
export async function withCheckpoint(
  pool: Pool,
  checkpointTable: string,
  event: EventEnvelope,
  apply: (client: PoolClient) => Promise<void>,
): Promise<'applied' | 'duplicate'> {
  return withTransaction(pool, async (client) => {
    await client.query(`INSERT INTO ${checkpointTable} (stream_id, last_version) VALUES ($1, 0) ON CONFLICT (stream_id) DO NOTHING`, [event.streamId]);
    const { rows } = await client.query<{ last_version: number }>(`SELECT last_version FROM ${checkpointTable} WHERE stream_id = $1 FOR UPDATE`, [event.streamId]);
    const last = rows[0]!.last_version;
    if (event.version <= last) return 'duplicate';
    if (event.version > last + 1) throw new GapError(event.streamId, last + 1, event.version);
    await apply(client);
    await client.query(`UPDATE ${checkpointTable} SET last_version = $2 WHERE stream_id = $1`, [event.streamId, event.version]);
    return 'applied';
  });
}

/**
 * Apply an event to the order summary, the timeline and the checkpoint in ONE transaction.
 * Already-applied versions are skipped; a missing version throws GapError.
 */
export async function handleEvent(pool: Pool, event: EventEnvelope): Promise<'applied' | 'duplicate'> {
  return withCheckpoint(pool, 'projection_checkpoint', event, async (client) => {
    const existing = await client.query<SummaryRow>('SELECT * FROM order_summary WHERE order_id = $1', [event.streamId]);
    const next = applyEvent(existing.rows[0] ? toSummary(existing.rows[0]) : null, event);
    if (next) {
      await client.query(
        `INSERT INTO order_summary (order_id, status, customer_id, total_cents, lines, simulate, placed_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (order_id) DO UPDATE SET status = $2, customer_id = $3, total_cents = $4, lines = $5, simulate = $6, placed_at = $7, version = $8`,
        [next.orderId, next.status, next.customerId, next.totalCents, JSON.stringify(next.lines), next.simulate, next.placedAt, next.version],
      );
    }
    await client.query(
      'INSERT INTO order_timeline (stream_id, version, type, actor, occurred_at, payload) VALUES ($1, $2, $3, $4, $5, $6)',
      [event.streamId, event.version, event.type, JSON.stringify(event.actor), event.occurredAt, JSON.stringify(event.payload ?? null)],
    );
  });
}

/** A read model: the tables a rebuild empties, and how one event is folded into them. */
export interface ReadModel {
  name: string;
  /** Emptied by a rebuild: the read model's tables and its checkpoint. */
  tables: string[];
  handle(pool: Pool, event: EventEnvelope): Promise<'applied' | 'duplicate'>;
}

/** The order summary and timeline behind `GET /orders/:id`. */
export const summaryModel: ReadModel = {
  name: 'summary',
  tables: ['order_summary', 'order_timeline', 'projection_checkpoint'],
  handle: handleEvent,
};

interface TimelineRow {
  version: number;
  type: string;
  actor: Actor;
  occurred_at: Date;
  payload: unknown;
}

/** The timeline of an order in event order, or null when the projection has not seen the order yet. */
export async function readTimeline(pool: Pool, orderId: string): Promise<OrderTimeline | null> {
  const { rows } = await pool.query<TimelineRow>('SELECT * FROM order_timeline WHERE stream_id = $1 ORDER BY version', [orderId]);
  if (rows.length === 0) return null;
  return {
    orderId,
    entries: rows.map((r) => ({ version: r.version, type: r.type, actor: r.actor, occurredAt: r.occurred_at.toISOString(), payload: r.payload })),
  };
}

export interface ProjectorOptions {
  pool: Pool;
  /** Dedicated connection: the consumer's blocking reads hold it. */
  redis: Redis;
  stream: string;
  group: string;
  consumer: string;
  /** What to build; defaults to the order summary and timeline. */
  model?: ReadModel;
  blockMs?: number;
  retryDelayMs?: number;
  /** How long one entry may take before `stuck()` reports it. */
  stuckAfterMs?: number;
  onError?: (err: unknown) => void;
}

/** A rebuild was asked for while another one of the same read model was running. */
export class RebuildInProgressError extends Error {
  constructor(name: string) {
    super(`The ${name} read model is already being rebuilt`);
    this.name = 'RebuildInProgressError';
  }
}

export interface RunningProjector {
  name: string;
  group: string;
  stop(): Promise<void>;
  /** Settles when the current consumer halts (for example on a gap); replaced by a rebuild. */
  readonly done: Promise<void>;
  /** Why the consumer halted, if it did. */
  halted(): Error | undefined;
  /** Which entry it is stuck on, and why, if one has been failing for too long. It is still retrying. */
  stuck(): string | undefined;
  /** Whether what this read model says of the Order is out of date: it waits behind a Dead letter, or a Discard froze it. */
  isStale(orderId: string): boolean;
  /** How far behind the group is. */
  backlog(): Promise<GroupBacklog>;
  /** Where this read model stands: running or halted, and how far behind. */
  status(): Promise<ReadModelStatus>;
  /**
   * Empty the read model and replay the Stream into it from the start. Resolves once it is emptied and the group
   * is rewound; the replay carries on in the background (`backlog()` says when it is done). Recovers a halted projector.
   */
  rebuild(): Promise<void>;
}

/** Join the consumer group at the start of the stream and project every event. */
export async function startProjector(opts: ProjectorOptions): Promise<RunningProjector> {
  const { pool, redis, stream, group, consumer, blockMs, retryDelayMs, stuckAfterMs, onError } = opts;
  const model = opts.model ?? summaryModel;
  // A new group starts at the first entry, so a read model added later replays all history.
  await ensureGroup(redis, stream, group, '0');

  let abort = new AbortController();
  let done: Promise<void>;
  let halted: Error | undefined;
  let progress = watchProgress(stuckAfterMs);
  let rebuilding = false;
  const loadDeadLetters = () => openDeadLetters({ redis, stream, group, service: 'projector-service' });
  let deadLetters: DeadLetters = await loadDeadLetters();

  const launch = () => {
    abort = new AbortController();
    halted = undefined;
    progress = watchProgress(stuckAfterMs);
    const run = consume<unknown>({
      redis,
      stream,
      group,
      consumer,
      signal: abort.signal,
      blockMs,
      retryDelayMs,
      onError,
      progress,
      deadLetters,
      handler: async (raw) => {
        await model.handle(pool, readEvent(raw));
      },
    });
    done = run;
    run.catch((err: unknown) => {
      if (done !== run) return; // an old consumer that a rebuild replaced
      halted = err instanceof Error ? err : new Error(String(err));
      onError?.(err);
    });
  };
  launch();

  const stopConsumer = async () => {
    abort.abort();
    await done.catch(() => undefined);
  };

  return {
    name: model.name,
    group,
    get done() {
      return done;
    },
    halted: () => halted,
    stuck: () => (halted ? undefined : progress.stuck()),
    isStale: (orderId) => deadLetters.isBlocked(orderId) || deadLetters.isFrozen(orderId),
    backlog: () => groupBacklog(redis, stream, group),
    async status() {
      const { lag, pending } = await groupBacklog(redis, stream, group);
      return { name: model.name, group, state: halted ? 'halted' : 'running', reason: halted?.message ?? null, lag, pending, caughtUp: lag === 0 && pending === 0, blockedOrders: deadLetters.blockedCount(), discardedOrders: deadLetters.discardedCount() };
    },
    stop: stopConsumer,
    async rebuild() {
      if (rebuilding) throw new RebuildInProgressError(model.name);
      rebuilding = true;
      try {
        await stopConsumer();
        // Rewind first, empty second. A crash between the two leaves full tables and a group at the start: the replay
        // skips what it already applied and ends the same. The other order would leave empty tables and a group
        // that resumes mid-history, with orders missing for good.
        await resetGroup(redis, stream, group, '0');
        deadLetters = await loadDeadLetters();
        await withTransaction(pool, (client) => client.query(`TRUNCATE ${model.tables.join(', ')}`));
        launch();
      } finally {
        rebuilding = false;
      }
    },
  };
}

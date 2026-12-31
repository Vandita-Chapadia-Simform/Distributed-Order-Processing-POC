import { createHash } from 'node:crypto';
import {
  auditEntrySchema,
  MAX_REPLAYS,
  type Actor,
  type AuditEntry,
  type DeadLetter,
  type ReplayOutcome,
  type ReplayResponse,
  type StatsResponse,
} from '@dop/contracts';
import { deadLetterQueueName, retryQueueName, type ConfirmChannel, type GetMessage, type SystemTopology } from '@dop/messaging';
import { countDeadLetters, deadLetterStoreName, findDeadLetter, groupBacklog, listDeadLetters, requestDiscard, requestReplay, type GroupRef } from '@dop/streams';
import { Queue, type ConnectionOptions } from 'bullmq';
import type { Redis } from 'ioredis';

export interface JobQueueSpec {
  name: string;
  /** The service whose worker runs this queue; BullMQ does not record it. */
  service: string;
}

export interface OpsOptions {
  channel: ConfirmChannel;
  /** Holds the audit log and the replay counts of BullMQ jobs. */
  redis: Redis;
  /** The Redis Stream operator actions are recorded in. */
  auditStream: string;
  topology: SystemTopology;
  jobQueues: JobQueueSpec[];
  /** The Stream consumer groups whose Dead letters are shown. */
  streamGroups?: GroupRef[];
  bullConnection: ConnectionOptions;
  bullPrefix?: string;
  /** The most DLQ messages looked at in one pass. */
  scanLimit?: number;
}

export interface Ops {
  /** Whether `queue` is a DLQ or a job queue this service knows. */
  knows(queue: string): boolean;
  list(queue?: string): Promise<DeadLetter[]>;
  /** `undefined` when there is no such dead letter. */
  replay(queue: string, id: string, operator: Actor): Promise<ReplayOutcome | undefined>;
  replayAll(operator: Actor, queue?: string): Promise<ReplayResponse>;
  /** Whether something was discarded. */
  discard(queue: string, id: string, operator: Actor): Promise<boolean>;
  stats(): Promise<StatsResponse>;
  audit(limit?: number): Promise<AuditEntry[]>;
  close(): Promise<void>;
}

const FAILURE_HEADERS = ['x-attempt', 'x-failure-reason', 'x-failed-at', 'x-failed-service'];

const refusal = (count: number) => `already replayed ${count} times (the limit is ${MAX_REPLAYS})`;
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function parseBody(content: Buffer | string): unknown {
  try {
    return JSON.parse(content.toString());
  } catch {
    return content.toString();
  }
}

/** The id of a dead-lettered message: the broker's message id, else the one inside its body, else a hash of the body. */
function messageIdOf(msg: GetMessage, body: unknown): string {
  const own = str(msg.properties.messageId);
  if (own) return own;
  const inside = typeof body === 'object' && body !== null ? str((body as { messageId?: unknown }).messageId) : null;
  return inside ?? createHash('sha1').update(msg.content).digest('hex').slice(0, 16);
}

export function createOps({ channel: ch, redis, auditStream, topology, jobQueues, streamGroups = [], bullConnection, bullPrefix, scanLimit = 500 }: OpsOptions): Ops {
  const workQueues = Object.values(topology.queues);
  const dlqs = workQueues.map(deadLetterQueueName);
  const retryTiers = topology.spec.retryDelaysMs.length;
  const queues = new Map(jobQueues.map((spec) => [spec.name, { spec, queue: new Queue(spec.name, { connection: bullConnection, ...(bullPrefix ? { prefix: bullPrefix } : {}) }) }]));
  const groups = new Map(streamGroups.map((ref) => [deadLetterStoreName(ref), ref]));
  const replaysKey = `${bullPrefix ?? 'bull'}:replays`;

  // A DLQ is read by taking its messages without acknowledging them. Anything else reading it meanwhile
  // would find it empty, so the operations run one at a time.
  let chain: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  /** Take up to `limit` messages off a queue, unacknowledged: they are invisible to others until settled. */
  async function hold(queue: string): Promise<GetMessage[]> {
    const held: GetMessage[] = [];
    while (held.length < scanLimit) {
      const m = await ch.get(queue, { noAck: false });
      if (!m) break;
      held.push(m);
    }
    return held;
  }
  /** Messages already acknowledged: acknowledging or putting back one again would close the channel. */
  const settled = new WeakSet<GetMessage>();
  const ack = (m: GetMessage) => {
    ch.ack(m);
    settled.add(m);
  };
  /** Put the messages that were not settled back on their queue. */
  const putBack = (msgs: GetMessage[]) => {
    for (const m of msgs) if (!settled.has(m)) ch.nack(m, false, true);
  };

  function publishConfirmed(queue: string, content: Buffer, options: Parameters<ConfirmChannel['publish']>[3]) {
    return new Promise<void>((resolve, reject) => {
      ch.publish('', queue, content, options, (err: unknown) => (err ? reject(err) : resolve()));
    });
  }

  async function record(action: AuditEntry['action'], source: AuditEntry['source'], queue: string, id: string, failureReason: string | null, operator: Actor) {
    const entry: AuditEntry = { at: new Date().toISOString(), operator, action, source, queue, id, failureReason };
    await redis.xadd(auditStream, '*', 'data', JSON.stringify(entry));
  }

  // -------------------------------------------------------------- RabbitMQ

  function toDeadLetter(queue: string, msg: GetMessage): DeadLetter {
    const h = msg.properties.headers ?? {};
    const body = parseBody(msg.content);
    return {
      source: 'rabbitmq',
      queue,
      id: messageIdOf(msg, body),
      routingKey: str(h['x-routing-key']),
      attempts: num(h['x-attempt']),
      failureReason: str(h['x-failure-reason']),
      failedAt: str(h['x-failed-at']),
      failedService: str(h['x-failed-service']),
      replayCount: num(h['x-replay-count']),
      payload: body,
    };
  }

  /**
   * Send one held message back to its original queue: the replay count goes up, and the failure headers and
   * attempt count are dropped, so it gets a fresh run of retry tiers. The DLQ copy is acknowledged only after the
   * broker confirms the new one: a crash in between makes a duplicate, which the consumer's inbox absorbs.
   */
  async function replayHeld(queue: string, msg: GetMessage, operator: Actor): Promise<ReplayOutcome> {
    const item = toDeadLetter(queue, msg);
    if (item.replayCount >= MAX_REPLAYS) {
      return { queue, id: item.id, outcome: 'refused', reason: refusal(item.replayCount), replayCount: item.replayCount };
    }
    const headers: Record<string, unknown> = { ...msg.properties.headers };
    for (const name of FAILURE_HEADERS) delete headers[name];
    headers['x-replay-count'] = item.replayCount + 1;
    headers['x-replayed-by'] = operator.id;
    const original = str(headers['x-original-queue']) ?? queue.replace(/\.dlq$/, '');

    await record('replay', 'rabbitmq', queue, item.id, item.failureReason, operator);
    await publishConfirmed(original, msg.content, {
      persistent: true,
      contentType: msg.properties.contentType,
      messageId: msg.properties.messageId,
      headers,
    });
    ack(msg);
    return { queue, id: item.id, outcome: 'replayed', replayCount: item.replayCount + 1 };
  }

  // ---------------------------------------------------------------- BullMQ

  async function failedJobs(name: string): Promise<DeadLetter[]> {
    const { spec, queue } = queues.get(name)!;
    const jobs = await queue.getFailed(0, scanLimit - 1);
    const counts = jobs.length > 0 ? await redis.hmget(replaysKey, ...jobs.map((j) => `${name}:${j.id}`)) : [];
    return jobs.map((job, i) => ({
      source: 'bullmq',
      queue: name,
      id: String(job.id),
      routingKey: job.name,
      attempts: job.attemptsMade,
      failureReason: str(job.failedReason),
      failedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
      failedService: spec.service,
      replayCount: Number(counts[i] ?? 0),
      payload: job.data,
    }));
  }

  async function replayJob(name: string, id: string, operator: Actor): Promise<ReplayOutcome | undefined> {
    const job = await queues.get(name)!.queue.getJob(id);
    if (!job || !(await job.isFailed())) return undefined;
    const count = Number((await redis.hget(replaysKey, `${name}:${id}`)) ?? 0);
    if (count >= MAX_REPLAYS) {
      return { queue: name, id, outcome: 'refused', reason: refusal(count), replayCount: count };
    }
    await record('replay', 'bullmq', name, id, str(job.failedReason), operator);
    // Count first: a crash between the two then over-counts a replay, and never lets the cap be passed.
    await redis.hincrby(replaysKey, `${name}:${id}`, 1);
    await job.retry('failed', { resetAttemptsMade: true }); // through BullMQ: the queue's worker runs it again
    return { queue: name, id, outcome: 'replayed', replayCount: count + 1 };
  }

  // --------------------------------------------------------------- Streams

  async function streamLetters(name: string): Promise<DeadLetter[]> {
    return (await listDeadLetters(redis, groups.get(name)!, scanLimit)).map((d) => ({
      source: 'stream',
      queue: name,
      id: d.id,
      routingKey: d.type,
      attempts: d.attempts,
      failureReason: d.failureReason,
      failedAt: d.failedAt,
      failedService: d.failedService,
      replayCount: d.replayCount,
      payload: parseBody(d.data),
    }));
  }

  /** Hand the Dead letter to the group's own consumer: only it may move its read model or send its email. */
  async function replayStreamLetter(name: string, id: string, operator: Actor): Promise<ReplayOutcome | undefined> {
    const ref = groups.get(name)!;
    const letter = await findDeadLetter(redis, ref, id);
    if (!letter) return undefined;
    if (letter.replayCount < MAX_REPLAYS) await record('replay', 'stream', name, id, letter.failureReason, operator);
    const result = await requestReplay(redis, ref, id, MAX_REPLAYS);
    return result && { queue: name, id, ...result, ...(result.outcome === 'refused' ? { reason: refusal(result.replayCount) } : {}) };
  }

  // ------------------------------------------------------------------- API

  const knows = (queue: string) => dlqs.includes(queue) || queues.has(queue) || groups.has(queue);

  return {
    knows,

    async list(only) {
      return serialize(async () => {
        const out: DeadLetter[] = [];
        for (const dlq of only === undefined ? dlqs : dlqs.filter((q) => q === only)) {
          const held = await hold(dlq);
          try {
            out.push(...held.map((m) => toDeadLetter(dlq, m)));
          } finally {
            putBack(held);
          }
        }
        for (const name of only === undefined ? [...queues.keys()] : queues.has(only) ? [only] : []) out.push(...(await failedJobs(name)));
        for (const name of only === undefined ? [...groups.keys()] : groups.has(only) ? [only] : []) out.push(...(await streamLetters(name)));
        return out;
      });
    },

    async replay(queue, id, operator) {
      return serialize(async () => {
        if (queues.has(queue)) return replayJob(queue, id, operator);
        if (groups.has(queue)) return replayStreamLetter(queue, id, operator);
        if (!dlqs.includes(queue)) return undefined;
        const held = await hold(queue);
        const target = held.find((m) => toDeadLetter(queue, m).id === id);
        try {
          return target ? await replayHeld(queue, target, operator) : undefined;
        } finally {
          putBack(held);
        }
      });
    },

    async replayAll(operator, only) {
      return serialize(async () => {
        const results: ReplayOutcome[] = [];
        for (const dlq of only === undefined ? dlqs : dlqs.filter((q) => q === only)) {
          const held = await hold(dlq);
          try {
            for (const msg of held) results.push(await replayHeld(dlq, msg, operator));
          } finally {
            putBack(held);
          }
        }
        for (const name of only === undefined ? [...queues.keys()] : queues.has(only) ? [only] : []) {
          for (const item of await failedJobs(name)) {
            const outcome = await replayJob(name, item.id, operator);
            if (outcome) results.push(outcome);
          }
        }
        for (const name of only === undefined ? [...groups.keys()] : groups.has(only) ? [only] : []) {
          for (const item of await streamLetters(name)) {
            const outcome = await replayStreamLetter(name, item.id, operator);
            if (outcome) results.push(outcome);
          }
        }
        const replayedCount = results.filter((r) => r.outcome === 'replayed').length;
        return { replayed: replayedCount, refused: results.length - replayedCount, results };
      });
    },

    async discard(queue, id, operator) {
      return serialize(async () => {
        if (queues.has(queue)) {
          const job = await queues.get(queue)!.queue.getJob(id);
          if (!job || !(await job.isFailed())) return false;
          await record('discard', 'bullmq', queue, id, str(job.failedReason), operator);
          await job.remove();
          await redis.hdel(replaysKey, `${queue}:${id}`); // a reused job id starts from zero
          return true;
        }
        const ref = groups.get(queue);
        if (ref) {
          const letter = await findDeadLetter(redis, ref, id);
          if (!letter) return false;
          await record('discard', 'stream', queue, id, letter.failureReason, operator);
          return requestDiscard(redis, ref, id);
        }
        if (!dlqs.includes(queue)) return false;
        const held = await hold(queue);
        const target = held.find((m) => toDeadLetter(queue, m).id === id);
        try {
          if (!target) return false;
          await record('discard', 'rabbitmq', queue, id, toDeadLetter(queue, target).failureReason, operator);
          ack(target);
          return true;
        } finally {
          putBack(held);
        }
      });
    },

    async stats() {
      return serialize(async () => {
        const rabbitmq: StatsResponse['rabbitmq'] = [];
        for (const work of workQueues) {
          const names = [
            { name: work, kind: 'work' as const },
            ...Array.from({ length: retryTiers }, (_, i) => ({ name: retryQueueName(work, i + 1), kind: 'retry' as const })),
            { name: deadLetterQueueName(work), kind: 'dlq' as const },
          ];
          for (const { name, kind } of names) {
            const q = await ch.checkQueue(name);
            rabbitmq.push({ name, kind, depth: q.messageCount, consumers: q.consumerCount });
          }
        }
        const bullmq: StatsResponse['bullmq'] = [];
        for (const [name, { queue }] of queues) {
          const c = await queue.getJobCounts('waiting', 'active', 'delayed', 'completed', 'failed');
          bullmq.push({ name, waiting: c.waiting ?? 0, active: c.active ?? 0, delayed: c.delayed ?? 0, completed: c.completed ?? 0, failed: c.failed ?? 0 });
        }
        const streams: NonNullable<StatsResponse['streams']> = [];
        for (const ref of groups.values()) {
          streams.push({ name: ref.stream, group: ref.group, ...(await groupBacklog(redis, ref.stream, ref.group)), deadLetters: await countDeadLetters(redis, ref) });
        }
        const deadLetters = rabbitmq.filter((q) => q.kind === 'dlq').reduce((n, q) => n + q.depth, 0) + bullmq.reduce((n, q) => n + q.failed, 0) + streams.reduce((n, s) => n + s.deadLetters, 0);
        return { rabbitmq, bullmq, streams, deadLetters };
      });
    },

    async audit(limit = 100) {
      const rows = await redis.xrevrange(auditStream, '+', '-', 'COUNT', limit);
      return rows.map(([, fields]) => auditEntrySchema.parse(JSON.parse(fields[fields.indexOf('data') + 1] as string)));
    },

    async close() {
      await Promise.all([...queues.values()].map(({ queue }) => queue.close()));
    },
  };
}

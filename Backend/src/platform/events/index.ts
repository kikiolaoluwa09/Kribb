import { asc, inArray, isNull, sql } from 'drizzle-orm';
import type { DomainEvent, EventType, NewEvent } from '../../contracts/events.js';
import { EVENTS } from '../../contracts/events.js';
import type { Tx } from '../../contracts/index.js';
import { q, schema, type Db } from '../db/index.js';
import { errorFields, type Logger } from '../logger/index.js';
import type { QueueHub, QueueName } from '../queue/index.js';
import type { Redis } from '../redis/index.js';
import type { Telemetry } from '../telemetry/index.js';
import type { Clock } from '../time/index.js';

type Row = typeof schema.domainEvents.$inferSelect;
export const toEvent = (r: Row): DomainEvent => ({
  id: String(r.id), type: r.type as EventType, aggregate: r.aggregate, aggregateId: r.aggregateId, dealId: r.dealId,
  audience: r.audience, payload: r.payload as DomainEvent['payload'], occurredAt: r.occurredAt.toISOString(),
});

/** Writes to the outbox in the caller's transaction. Never enqueue a job from inside a transaction; emit an event instead. */
export type Emit = <T extends EventType>(tx: Tx, event: NewEvent<T>) => Promise<string>;
export const createEmit = (clock: Clock): Emit => async (tx, e) => {
  const payload = EVENTS[e.type].schema.parse(e.payload);
  const [row] = await q(tx).insert(schema.domainEvents).values({
    type: e.type, aggregate: e.aggregate, aggregateId: e.aggregateId, dealId: e.dealId ?? null,
    audience: e.audience ?? [], payload, occurredAt: clock.now(),
  }).returning({ id: schema.domainEvents.id });
  return String(row!.id);
};

export type EventHandler<T extends EventType> = (event: DomainEvent<T>) => Promise<void>;
interface Subscription { consumer: string; queue: QueueName }

/** Delivery is at least once: a handler may see the same event again and must cope. */
export interface EventBus {
  on<T extends EventType>(type: T, opts: { consumer: string; queue: QueueName }, handler: EventHandler<T>): void;
  /** Sends out one batch. Returns how many events went. */
  dispatchOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

const LOCK_ID = 7_231_001; // one dispatcher at a time keeps events in order
const BATCH = 100;

export const createEventBus = (d: {
  db: Db; redis: Redis; queues: QueueHub; clock: Clock; logger: Logger; telemetry: Telemetry; channel: string; pollMs?: number;
}): EventBus => {
  const subscriptions = new Map<EventType, Subscription[]>();
  let stopped = true;
  let loop: Promise<void> = Promise.resolve();

  const dispatchOnce = () => d.db.tx(async (tx) => {
    const lock = await q(tx).execute<{ ok: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${LOCK_ID}) AS ok`);
    if (!lock.rows[0]!.ok) return 0;
    const rows = await q(tx).select().from(schema.domainEvents).where(isNull(schema.domainEvents.dispatchedAt)).orderBy(asc(schema.domainEvents.id)).limit(BATCH);
    d.telemetry.outboxLag.set(rows[0] ? Math.max(0, (d.clock.now().getTime() - rows[0].occurredAt.getTime()) / 1000) : 0);
    if (rows.length === 0) return 0;
    for (const event of rows.map(toEvent)) {
      // The job ID removes duplicates when a crash makes us send the same batch again.
      for (const s of subscriptions.get(event.type) ?? []) {
        await d.queues.enqueue(s.queue, { name: s.consumer, data: event, jobId: `event-${event.id}-${s.consumer}`, dealId: event.dealId });
      }
      await d.redis.publish(d.channel, JSON.stringify(event));
    }
    await q(tx).update(schema.domainEvents).set({ dispatchedAt: d.clock.now() }).where(inArray(schema.domainEvents.id, rows.map((r) => r.id)));
    return rows.length;
  });

  return {
    on(type, { consumer, queue }, handler) {
      d.queues.handle(queue, consumer, (job) => handler(job.data as Parameters<typeof handler>[0]));
      subscriptions.set(type, [...(subscriptions.get(type) ?? []), { consumer, queue }]);
    },
    dispatchOnce,
    start() {
      if (!stopped) return;
      stopped = false;
      loop = (async () => {
        while (!stopped) {
          const sent = await dispatchOnce().catch((e: unknown) => {
            d.logger.error('event dispatch failed', errorFields(e));
            return 0;
          });
          if (sent < BATCH) await new Promise((r) => setTimeout(r, d.pollMs ?? 250));
        }
      })();
    },
    async stop() { stopped = true; await loop; },
  };
};

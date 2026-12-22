import type { ServerResponse } from 'node:http';
import { and, asc, eq, gt, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { eventForViewer, type DomainEvent } from '../../contracts/events.js';
import type { Actor, Ports, Uuid } from '../../contracts/index.js';
import { schema, type Db } from '../db/index.js';
import { toEvent } from '../events/index.js';
import { errorFields, type Logger } from '../logger/index.js';
import { createRedis } from '../redis/index.js';
import { addHours, type Clock } from '../time/index.js';

type AppUser = Extract<Actor, { type: 'user' }>;
export interface SseHub {
  /** The viewer's live role on a deal right now, or null. */
  dealRole(dealId: Uuid, user: AppUser): Promise<AppUser['role'] | null>;
  /** Streams until the client leaves or loses access. The caller has already checked access once. */
  stream(res: ServerResponse, o: { user: AppUser; dealId?: Uuid; lastEventId?: string | undefined; requestId: string }): Promise<void>;
  start(): Promise<void>;
  close(): Promise<void>;
}

const REPLAY_HOURS = 24;
const REPLAY_LIMIT = 1_000;
const MAX_UNSENT = 1_048_576; // a client this far behind is dropped; it reconnects and replays

export const createSseHub = (d: { db: Db; redisUrl: string; channel: string; ports: Ports; clock: Clock; logger: Logger; heartbeatMs?: number }): SseHub => {
  const listeners = new Set<(e: DomainEvent) => void>();
  const open = new Set<() => void>();
  const { domainEvents: t, dealParticipants: p } = schema;
  let connection: ReturnType<typeof createRedis> | null = null;

  const dealRole: SseHub['dealRole'] = async (dealId, user) => {
    const [row] = await d.db.primary.select({ role: p.role }).from(p).where(and(eq(p.dealId, dealId), eq(p.userId, user.id), isNull(p.accessEndedAt)));
    if (row?.role !== user.role) return null;
    // 4.4: an agent also needs the mandate that covers this deal, active or ended after they hosted its inspection.
    if (user.role === 'agent' && (await d.ports.mandates.forDeal(dealId))?.agentId !== user.id) return null;
    return user.role;
  };

  const replay = async (last: string, userId: Uuid, dealId?: Uuid) => {
    const id = BigInt(last);
    // IDs are handed out before commit, so a lower one can be sent later than a higher one. Comparing dispatch time
    // too catches those. It may repeat an event, and clients drop repeats by ID.
    const sentAfter = sql`${t.dispatchedAt} >= (SELECT e.dispatched_at FROM ops.domain_events e WHERE e.id = ${id})`;
    const rows = await d.db.primary.select().from(t).where(and(
      sql`${t.audience} @> ARRAY[${userId}]::uuid[]`, isNotNull(t.dispatchedAt), gt(t.occurredAt, addHours(d.clock.now(), -REPLAY_HOURS)),
      ne(t.id, id), or(gt(t.id, id), sentAfter), dealId ? eq(t.dealId, dealId) : undefined,
    )).orderBy(asc(t.id)).limit(REPLAY_LIMIT);
    return rows.map(toEvent);
  };

  return {
    dealRole,
    async start() {
      connection = createRedis(d.redisUrl);
      await connection.subscribe(d.channel);
      connection.on('message', (_c, text) => {
        const event = JSON.parse(text) as DomainEvent;
        for (const l of listeners) l(event);
      });
    },
    async stream(res, { user, dealId, lastEventId, requestId }) {
      const sent = new Set<string>();
      let ended = false;
      let chain: Promise<void> = Promise.resolve();
      let finished: () => void = () => undefined;
      const done = new Promise<void>((r) => { finished = r; });
      const end = () => {
        if (ended) return;
        ended = true;
        clearInterval(heartbeat);
        listeners.delete(onEvent);
        open.delete(end);
        res.end();
        finished();
      };
      const write = (text: string) => { if (!ended && (res.writableLength > MAX_UNSENT || !res.write(text) && res.destroyed)) end(); };

      const deliver = async (event: DomainEvent) => {
        if (ended || sent.has(event.id) || !event.audience.includes(user.id) || (dealId && event.dealId !== dealId)) return;
        // Asked again every time: access may have ended since the last event.
        if (!(await d.ports.sessions.isLive(user.sessionId))) return end();
        if (event.dealId && !(await dealRole(event.dealId, user))) return dealId ? end() : undefined;
        const data = eventForViewer(event, user.role);
        if (!data) return;
        if (sent.size > 5_000) sent.clear();
        sent.add(event.id);
        write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const queue = (work: () => Promise<void>) => {
        chain = chain.then(work).catch((e: unknown) => { d.logger.error('stream failed', { request_id: requestId, ...errorFields(e) }); end(); });
      };
      const onEvent = (e: DomainEvent) => queue(() => deliver(e));
      const heartbeat = setInterval(() => write(': heartbeat\n\n'), d.heartbeatMs ?? 25_000);

      res.on('close', end).on('error', end);
      open.add(end);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no', 'x-request-id': requestId });
      write('retry: 3000\n\n');
      // Replay is queued before listening starts, and live events queue behind it, so none fall in between.
      if (lastEventId) {
        queue(async () => {
          const missed = await replay(lastEventId, user.id, dealId);
          for (const e of missed) await deliver(e);
          if (missed.length === REPLAY_LIMIT) end(); // more to come: the client reconnects from here
        });
      }
      listeners.add(onEvent);
      await done;
    },
    async close() {
      for (const end of [...open]) end();
      connection?.disconnect();
    },
  };
};

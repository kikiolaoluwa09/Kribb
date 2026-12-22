import { and, eq, lt, sql } from 'drizzle-orm';
import type { Tx, Uuid } from '../../contracts/index.js';
import { sha256 } from '../crypto/index.js';
import { q, schema, type Db } from '../db/index.js';
import { fail } from '../errors/index.js';
import { addHours, addMs, type Clock } from '../time/index.js';

export interface IdempotentRequest { key: Uuid; actorId: Uuid; /** Method and real path, so one key can't be used on two deals. */ route: string; body: unknown }
export interface StoredResponse { status: number; body: unknown }
export interface IdempotentResult extends StoredResponse { replayed: boolean }

const TTL_HOURS = 24;
const LEASE_MS = 60_000;
const t = schema.idempotencyKeys;

const canonical = (v: unknown): string =>
  Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
    : v !== null && typeof v === 'object' && !(v instanceof Date)
      ? `{${Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`
      : JSON.stringify(v ?? null);

export interface Idempotency {
  /**
   * The normal choice. The key, the work and the response commit together. A second request with the same key waits on
   * the database until the first commits, then gets its response. If the work throws, nothing is kept and a retry runs again.
   */
  run(req: IdempotentRequest, work: (tx: Tx) => Promise<StoredResponse>): Promise<IdempotentResult>;
  /**
   * For work that must call a provider between two transactions, such as starting a payment. The key is reserved first
   * in its own transaction. If the process dies, the work runs again after a minute, so it must pass the same key to
   * the provider and look before sending again.
   */
  runWithProvider(req: IdempotentRequest, work: () => Promise<StoredResponse>): Promise<IdempotentResult>;
  purge(): Promise<number>;
}

export const createIdempotency = (db: Db, clock: Clock, opts: { waitMs?: number } = {}): Idempotency => {
  const mine = (r: IdempotentRequest) => and(eq(t.actorId, r.actorId), eq(t.key, r.key));
  const hashOf = (r: IdempotentRequest) => sha256(canonical(r.body));
  const reserve = async (tx: Tx, r: IdempotentRequest) => {
    await q(tx).delete(t).where(and(mine(r), lt(t.createdAt, addHours(clock.now(), -TTL_HOURS))));
    const rows = await q(tx).insert(t).values({ key: r.key, actorId: r.actorId, route: r.route, bodyHash: hashOf(r), createdAt: clock.now() })
      .onConflictDoNothing().returning({ key: t.key });
    return rows.length === 1;
  };
  const finish = (tx: Tx, r: IdempotentRequest, res: StoredResponse) =>
    q(tx).update(t).set({ statusCode: res.status, response: sql`${JSON.stringify(res.body ?? null)}::jsonb` }).where(mine(r));
  const read = async (tx: Tx | undefined, r: IdempotentRequest) => {
    const [row] = await db.on(tx).select().from(t).where(mine(r));
    if (row && (row.route !== r.route || !row.bodyHash.equals(hashOf(r)))) throw fail('IDEMPOTENCY_CONFLICT');
    return row;
  };
  const replay = (row: { statusCode: number | null; response: unknown }): IdempotentResult => ({ status: row.statusCode!, body: row.response, replayed: true });

  return {
    run: (r, work) => db.tx(async (tx) => {
      if (!(await reserve(tx, r))) {
        const row = await read(tx, r);
        if (row?.statusCode) return replay(row);
        throw fail('IDEMPOTENCY_CONFLICT', { in_progress: true });
      }
      const res = await work(tx);
      await finish(tx, r, res);
      return { ...res, replayed: false };
    }),
    async runWithProvider(r, work) {
      const giveUpAt = performance.now() + (opts.waitMs ?? 15_000);
      for (;;) {
        if (await db.tx((tx) => reserve(tx, r))) break;
        const row = await read(undefined, r);
        if (row?.statusCode) return replay(row);
        // Take over a reservation whose owner died. The timestamp check lets only one taker win.
        if (row && row.createdAt <= addMs(clock.now(), -LEASE_MS)) {
          const taken = await db.primary.update(t).set({ createdAt: clock.now() }).where(and(mine(r), eq(t.createdAt, row.createdAt))).returning({ key: t.key });
          if (taken.length === 1) break;
        }
        if (performance.now() > giveUpAt) throw fail('IDEMPOTENCY_CONFLICT', { in_progress: true });
        await new Promise((done) => setTimeout(done, 100));
      }
      try {
        const res = await work();
        await db.tx((tx) => finish(tx, r, res));
        return { ...res, replayed: false };
      } catch (e) {
        await db.primary.delete(t).where(mine(r));
        throw e;
      }
    },
    async purge() { return (await db.primary.delete(t).where(lt(t.createdAt, addHours(clock.now(), -TTL_HOURS))).returning({ key: t.key })).length; },
  };
};

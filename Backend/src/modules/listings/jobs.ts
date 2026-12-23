import { and, eq, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import type { Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { addDays, lagosDate, lagosDayAt } from '../../platform/time/index.js';
import type { Listing, Store } from './store.js';

const { listings: l, listingActivity: a, listingStatsDaily: d } = schema;
export type ActivityKind = 'view' | 'save' | 'enquiry' | 'offer';
const KEEP_DAYS = 7;
const BATCH = 5_000;

export const createJobs = (ctx: AppContext, store: Store) => {
  // ── A14: is it still available? ─────────────────────────────
  const freshness = async (): Promise<void> => {
    const now = ctx.clock.now();
    const [nudge, stale, pause] = await Promise.all((['listing.nudge_days', 'listing.stale_days', 'listing.pause_days'] as const).map((k) => ctx.config.getConfig(k, now)));
    const stageOf = (r: Listing): 'nudged' | 'stale' | 'paused' | null => {
      const since = r.availabilityConfirmedAt ?? r.publishedAt ?? r.createdAt;
      // Whole Lagos days, so an evening confirmation isn't chased a day late.
      const due = (days: number) => lagosDayAt(lagosDate(since), days) <= now;
      return due(pause!) ? 'paused' : due(stale!) ? (r.availabilityStage === 'stale' ? null : 'stale') : due(nudge!) && r.availabilityStage === null ? 'nudged' : null;
    };
    const candidates = await ctx.db.primary.select({ id: l.id }).from(l).where(and(eq(l.status, 'live'), isNull(l.deletedAt), lte(l.availabilityConfirmedAt, addDays(now, 1 - nudge!))));
    for (const { id } of candidates) {
      await ctx.db.tx(async (tx) => {
        const row = await store.lock(tx, id);
        const stage = row.status === 'live' ? stageOf(row) : null; // it may have been confirmed since
        if (!stage) return;
        const actor = { type: 'system', job: 'listings.freshness' } as const;
        if (stage === 'paused') await store.move(tx, row, 'paused', { actor, reason: 'stale', set: { pauseReason: 'stale' } });
        else await q(tx).update(l).set({ availabilityStage: stage }).where(eq(l.id, id));
        await ctx.emit(tx, { type: 'listing.availability_check', aggregate: 'listing', aggregateId: id, audience: store.audienceOf(row), payload: { listing_id: id, stage } });
      });
    }
  };

  /** Search compares the time itself, so nobody waits for this job to see a home. It clears the flag and starts everyone else's alerts. */
  const releaseEarlyAccess = async (): Promise<void> => {
    await ctx.db.tx(async (tx) => {
      const rows = await q(tx).update(l).set({ earlyAccessUntil: null }).where(and(isNotNull(l.earlyAccessUntil), lte(l.earlyAccessUntil, ctx.clock.now()))).returning({ id: l.id });
      for (const { id } of rows) await ctx.emit(tx, { type: 'listing.early_access_ended', aggregate: 'listing', aggregateId: id, payload: { listing_id: id } });
    });
  };

  // ── Statistics ──────────────────────────────────────────────
  /** `source` names the thing that happened, so counting it twice is impossible. */
  const record = async (kind: ActivityKind, listingId: Uuid, source: string, tx?: Tx): Promise<void> => {
    await ctx.db.on(tx).insert(a).values({ source: `${kind}:${source}`, listingId, kind, at: ctx.clock.now() }).onConflictDoNothing();
  };
  /** Adds each waiting row to its day once: both happen in one transaction. */
  const rollup = async (): Promise<void> => {
    const now = ctx.clock.now();
    for (;;) {
      const done = await ctx.db.tx(async (tx) => {
        const { rows } = await q(tx).execute<{ listing_id: Uuid; day: string; views: number; saves: number; enquiries: number; offers: number; n: number }>(sql`
          WITH taken AS (
            UPDATE ${a} SET rolled_up_at = ${now.toISOString()}::timestamptz
            WHERE source IN (SELECT source FROM ${a} WHERE rolled_up_at IS NULL ORDER BY at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED) RETURNING listing_id, kind, at
          )
          SELECT listing_id, to_char(at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') AS day, count(*) FILTER (WHERE kind = 'view')::int AS views, count(*) FILTER (WHERE kind = 'save')::int AS saves,
            count(*) FILTER (WHERE kind = 'enquiry')::int AS enquiries, count(*) FILTER (WHERE kind = 'offer')::int AS offers, count(*)::int AS n
          FROM taken GROUP BY 1, 2 ORDER BY 1, 2`);
        if (rows.length === 0) return 0;
        const boosted = await ctx.ports.sponsored.activeBoosts([...new Set(rows.map((r) => r.listing_id))], now);
        for (const r of rows) {
          const more = (c: PgColumn, by: number) => sql`COALESCE(${c}, 0) + ${by}`;
          await q(tx).insert(d).values({ listingId: r.listing_id, day: r.day, views: r.views, saves: r.saves, enquiries: r.enquiries, offers: r.offers, boosted: boosted.has(r.listing_id) })
            .onConflictDoUpdate({ target: [d.listingId, d.day], set: { views: more(d.views, r.views), saves: more(d.saves, r.saves), enquiries: more(d.enquiries, r.enquiries), offers: more(d.offers, r.offers), ...(boosted.has(r.listing_id) ? { boosted: true } : {}) } });
        }
        return rows.reduce((n, r) => n + r.n, 0);
      });
      if (done < BATCH) break;
    }
    await ctx.db.primary.delete(a).where(lte(a.rolledUpAt, addDays(now, -KEEP_DAYS)));
  };
  const stats = async (listingId: Uuid, days: number) => {
    const from = lagosDate(addDays(ctx.clock.now(), 1 - days));
    const rows = await ctx.db.replica.select().from(d).where(and(eq(d.listingId, listingId), sql`${d.day} >= ${from}::date`)).orderBy(d.day);
    const series = rows.map((r) => ({ day: r.day, views: r.views ?? 0, saves: r.saves ?? 0, enquiries: r.enquiries ?? 0, offers: r.offers ?? 0, boosted: r.boosted ?? false }));
    const total = (k: 'views' | 'saves' | 'enquiries' | 'offers') => series.reduce((n, r) => n + r[k], 0);
    return { from, totals: { views: total('views'), saves: total('saves'), enquiries: total('enquiries'), offers: total('offers') }, days: series };
  };
  /** From `deal.state_changed`: a deal's first question or visit request, and its first offer. */
  const dealMoved = async (dealId: Uuid, event: string): Promise<void> => {
    const kind = event === 'offer_made' ? 'offer' : event === 'question_asked' || event === 'inspection_requested' ? 'enquiry' : null;
    const deal = kind && (await ctx.ports.deals.get(dealId));
    if (kind && deal) await record(kind, deal.listingId, dealId);
  };
  return { freshness, releaseEarlyAccess, record, rollup, stats, dealMoved };
};
export type Jobs = ReturnType<typeof createJobs>;

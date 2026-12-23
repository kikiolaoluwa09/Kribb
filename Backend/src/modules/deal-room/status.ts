import type { AppContext } from '../../context.js';
import { schema } from '../../platform/db/index.js';
import { addMinutes } from '../../platform/time/index.js';

export type Bid = typeof schema.bids.$inferSelect;
export type Visit = typeof schema.inspections.$inferSelect;
export const BID_STATUSES = ['active', 'superseded', 'withdrawn', 'accepted', 'expired', 'closed'] as const;
export type BidStatus = (typeof BID_STATUSES)[number];
export const VISIT_STATUSES = ['requested', 'suggested', 'confirmed', 'declined', 'cancelled', 'lapsed', 'completed', 'no_show'] as const;
export type VisitStatus = (typeof VISIT_STATUSES)[number];
/** At most one of these on a deal; the database checks. */
export const OPEN_VISIT: VisitStatus[] = ['requested', 'suggested', 'confirmed'];

/** What a stored status means now. A deadline that has passed counts at once, not when the job gets to it. */
export const createStatus = (ctx: AppContext) => {
  const passed = async (at: Date | null) => at !== null && ctx.clock.now() >= (await ctx.windows.effectiveDeadline(at));
  return {
    passed,
    bid: async (b: Bid): Promise<BidStatus> => (b.status === 'active' && (await passed(b.expiresAt)) ? 'expired' : (b.status as BidStatus)),
    async visit(v: Visit): Promise<VisitStatus> {
      if ((v.status === 'requested' || v.status === 'suggested') && (await passed(v.replyBy))) return 'lapsed';
      if (v.status !== 'confirmed') return v.status as VisitStatus;
      const { complete_after_minutes: wait } = await ctx.config.getConfig('inspection.rules', ctx.clock.now());
      return ctx.clock.now() >= addMinutes(v.endsAt, wait) ? 'completed' : 'confirmed';
    },
  };
};
export type Status = ReturnType<typeof createStatus>;

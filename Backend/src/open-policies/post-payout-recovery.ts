// TODO(open-question Q14, spec 18.4): provisional default, not a decision.
import type { PostPayoutRecoveryPolicy } from '../contracts/index.js';
import type { Config } from '../platform/config/index.js';
import { allocate, minKobo, sum } from '../platform/money/index.js';
import type { Clock } from '../platform/time/index.js';

/** Who repays the renter when a refund is decided after payout? For now: each recipient owes back their share. */
export const createPostPayoutRecoveryPolicy = (d: { config: Config; clock: Clock }): PostPayoutRecoveryPolicy => ({
  questionRef: 'Q14',
  get confirmed() { return d.config.peek('policy.post_payout_recovery', d.clock.now()).confirmed; },
  async plan({ refund, paidOut }) {
    const c = await d.config.getConfig('policy.post_payout_recovery', d.clock.now());
    const total = sum(paidOut.map((p) => p.amount));
    const owed = total === 0 ? paidOut.map((p) => p.amount) : allocate(minKobo(refund, total), paidOut.map((p) => p.amount));
    const has = (party: string) => paidOut.some((p) => p.party === party);
    return {
      refundRenterNow: c.refund_renter_now, // false: paying the renter first would use someone else's money
      recoveries: paidOut.map((p, i) => ({ payoutId: p.payoutId, amount: owed[i]!, method: c.method })).filter((r) => r.amount > 0),
      sanctionsAfterDays: c.sanctions_after_days,
      sanctions: [...(has('agent') ? ['pause_new_mandates' as const] : []), ...(has('landlord') ? ['pause_new_listings' as const] : [])],
    };
  },
});

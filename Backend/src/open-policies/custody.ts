// TODO(open-question Q1a, spec 18.4): provisional default, not a decision.
import type { CustodyPolicy } from '../contracts/index.js';
import type { Config } from '../platform/config/index.js';
import type { Clock } from '../platform/time/index.js';

/** Does holding move-in money in Kribb's own partner balance need a licence, and what may the screens say? */
export const createCustodyPolicy = (d: { config: Config; clock: Clock; partnerMode: 'fake' | 'sandbox' | 'live' }): CustodyPolicy => ({
  questionRef: 'Q1a',
  get confirmed() { return d.config.peek('policy.custody', d.clock.now()).confirmed; },
  async liveCollectionAllowed() {
    if (d.partnerMode !== 'live') return { allowed: true };
    const { confirmed } = await d.config.getConfig('policy.custody', d.clock.now());
    return confirmed ? { allowed: true } : { allowed: false, reason: 'custody_unconfirmed' };
  },
  fundsLocationLabel: ({ state }) => ({ key: `custody.${state}`, text: d.config.peek('policy.custody', d.clock.now()).labels[state] }),
});

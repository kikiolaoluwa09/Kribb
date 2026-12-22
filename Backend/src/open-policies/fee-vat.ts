// TODO(open-question Q22, spec 18.4): provisional default, not a decision.
import type { FeeVatPolicy } from '../contracts/index.js';
import type { Config } from '../platform/config/index.js';
import { ZERO, bps, splitInclusive } from '../platform/money/index.js';
import type { Clock } from '../platform/time/index.js';

/** Do the 2% and 1.5% fees include VAT? For now: yes. The gross never changes either way. */
export const createFeeVatPolicy = (d: { config: Config; clock: Clock }): FeeVatPolicy => ({
  questionRef: 'Q22',
  get confirmed() { return d.config.peek('policy.fee_vat', d.clock.now()).confirmed; },
  breakdown(gross, _line, at) {
    const policy = d.config.peek('policy.fee_vat', at);
    const showOnReceipt = policy.confirmed && policy.show_on_receipt;
    if (policy.treatment === 'none') return { gross, net: gross, vat: ZERO, vatBps: bps(0), treatment: 'none', showOnReceipt };
    const vatBps = d.config.peek('vat.rate_bps', at);
    const { net, tax } = splitInclusive(gross, vatBps);
    return { gross, net, vat: tax, vatBps, treatment: 'inclusive', showOnReceipt };
  },
  extraLines: () => [],
});

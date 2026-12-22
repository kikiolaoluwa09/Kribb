import type { OpenPolicies, OpenPolicy } from '../contracts/index.js';
import type { Config } from '../platform/config/index.js';
import type { Clock } from '../platform/time/index.js';
import { createCustodyPolicy } from './custody.js';
import { createFeeVatPolicy } from './fee-vat.js';
import { createPostPayoutRecoveryPolicy } from './post-payout-recovery.js';

export const createOpenPolicies = (d: { config: Config; clock: Clock; partnerMode: 'fake' | 'sandbox' | 'live' }): OpenPolicies => ({
  custody: createCustodyPolicy(d), postPayoutRecovery: createPostPayoutRecoveryPolicy(d), feeVat: createFeeVatPolicy(d),
});

/** The questions still open. Prompt 05 blocks live collection on Q1a; prompt 13 blocks a money launch on any. */
export const assertLaunchGates = (policies: OpenPolicies): OpenPolicy['questionRef'][] =>
  Object.values(policies).filter((p: OpenPolicy) => !p.confirmed).map((p: OpenPolicy) => p.questionRef);

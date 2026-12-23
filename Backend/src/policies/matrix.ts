import { accountPolicies } from './account.js';
import { casePolicies } from './case.js';
import { dealPolicies } from './deal.js';
import { listingPolicies } from './listing.js';
import { mandatePolicies } from './mandate.js';
import { verificationPolicies } from './verification.js';
import type { Row } from './types.js';

/** 4.3 as data. A column missing from a row means never. */
export const MATRIX = { ...listingPolicies, ...mandatePolicies, ...dealPolicies, ...casePolicies, ...accountPolicies, ...verificationPolicies } as const satisfies Record<string, Row>;
export type Action = keyof typeof MATRIX;
export const ACTIONS = Object.keys(MATRIX) as Action[];
export const rowOf = (action: Action): Row => MATRIX[action];

/** 4.4: all that a suspended account can still see, and only while it is open. */
export const ALLOWED_WHEN_SUSPENDED: readonly Action[] = ['deal.view', 'case.view', 'payout.view'];

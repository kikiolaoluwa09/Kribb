import type { Row } from './types.js';

/** 7.4: LASRERA and document checks are a listing reviewer's decision. Opening one shows a private document, so it is audited. */
export const verificationPolicies = {
  'verification.review': { cells: { listing_reviewer: 'Y' }, record: true, derived: true },
  /** 9.4: a lost authenticator takes two admins. Neither may be the person it is for. */
  'staff.reset_totp': { cells: { admin: { basis: 'Y', when: 'not_maker' } }, derived: true },
} as const satisfies Record<string, Row>;

import type { Row } from './types.js';

export const mandatePolicies = {
  'mandate.manage': { cells: { landlord: 'Own' } }, // invite, appoint, end
  'mandate.respond': { cells: { agent: 'Y', agency_owner: 'Y' } }, // apply, accept, decline
} as const satisfies Record<string, Row>;

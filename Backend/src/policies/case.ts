import type { Row } from './types.js';

const parties = { renter: 'Party', landlord: 'Party', agent: 'Party', agency_owner: 'Party' } as const;

export const casePolicies = {
  'case.raise': { cells: parties },
  'case.view': { cells: { ...parties, case_reviewer: 'Y', case_lead: 'Y', admin: 'Y' }, record: true, derived: true },
  'case.add_evidence': { cells: { ...parties, case_reviewer: 'Y', case_lead: 'Y' } },
  'case.request_review': { cells: parties, derived: true },
  'case.queue': { cells: { case_reviewer: 'Y', case_lead: 'Y' }, derived: true },
  /** Asking for evidence, writing to the parties, closing. */
  'case.work': { cells: { case_reviewer: { basis: 'Y', when: 'assigned' }, case_lead: 'Y' }, derived: true },
  'case.assign': { cells: { case_lead: 'Y' }, derived: true },
  'case.decide': { cells: { case_reviewer: { basis: 'Y', when: 'assigned' }, case_lead: 'Y' }, money: true },
  'case.approve_high_value': { cells: { case_lead: { basis: 'Y', when: 'not_maker' } }, money: true },
  'case.handle_review': { cells: { case_reviewer: { basis: 'Y', when: 'not_decider' }, case_lead: { basis: 'Y', when: 'not_decider' } }, money: true }, // R27
} as const satisfies Record<string, Row>;

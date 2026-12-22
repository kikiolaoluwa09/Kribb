import type { Row } from './types.js';

const bothSides = { renter: 'Party', landlord: 'Party', agent: 'Party', agency_owner: 'Party' } as const;

export const dealPolicies = {
  'inquiry.start': { cells: { renter: 'Y' } }, // ask a question, request an inspection
  'inspection.respond': { cells: { landlord: { basis: 'Own', when: 'no_agent' }, agent: 'Mand', agency_owner: 'Mand' } },
  'offer.make': { cells: { renter: 'Party' } },
  'counter.make': { cells: { landlord: 'Party', agent: 'Party', agency_owner: 'Party' } },
  // R12: an agent never accepts, whatever route asks.
  'terms.accept': { cells: { landlord: 'Party' }, money: true, denied: { agent: 'ONLY_LANDLORD_ACCEPTS', agency_owner: 'ONLY_LANDLORD_ACCEPTS' } },
  'terms.agree_and_pay': { cells: { renter: 'Party' }, money: true },
  'move_in.confirm': { cells: { renter: 'Party', landlord: 'Party' }, money: true },
  'deal.view': { cells: { ...bothSides, case_reviewer: 'Y', case_lead: 'Y', finance_ops: 'Y', admin: 'Y' }, record: true, derived: true },
  'deal.search': { cells: { case_reviewer: 'Y', case_lead: 'Y', finance_ops: 'Y', support: 'Y', admin: 'Y' }, record: true },
  'payment_report.view': { cells: { case_reviewer: 'Y', case_lead: 'Y', finance_ops: 'Y', admin: 'Y' }, record: true },
} as const satisfies Record<string, Row>;

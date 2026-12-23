import type { Row } from './types.js';

const bothSides = { renter: 'Party', landlord: 'Party', agent: 'Party', agency_owner: 'Party' } as const;

export const dealPolicies = {
  'inquiry.start': { cells: { renter: 'Y' } }, // ask a question, request an inspection
  'inspection.respond': { cells: { landlord: { basis: 'Own', when: 'no_agent' }, agent: 'Mand', agency_owner: 'Mand' } },
  'offer.make': { cells: { renter: 'Party' } },
  'counter.make': { cells: { landlord: 'Party', agent: 'Party', agency_owner: 'Party' } },
  /** The renter's half of accepting a price (10.x). Not a row of 4.3, which only says who may accept for the landlord. */
  'counter.accept': { cells: { renter: 'Party' }, money: true, derived: true, denied: { agent: 'ONLY_LANDLORD_ACCEPTS', agency_owner: 'ONLY_LANDLORD_ACCEPTS' } },
  /** Ask, reply, cancel a visit or report a no-show: anything either side may do in the room. */
  'deal.take_part': { cells: bothSides, derived: true },
  /** Go on with the home, or pass on it. */
  'deal.decide': { cells: { renter: 'Party' }, derived: true },
  // R12: an agent never accepts, whatever route asks.
  'terms.accept': { cells: { landlord: 'Party' }, money: true, denied: { agent: 'ONLY_LANDLORD_ACCEPTS', agency_owner: 'ONLY_LANDLORD_ACCEPTS' } },
  'terms.agree_and_pay': { cells: { renter: 'Party' }, money: true },
  'move_in.confirm': { cells: { renter: 'Party', landlord: 'Party' }, money: true },
  /** Only a renter's request waits for an answer, and only the landlord can give it (G-04). */
  'cancellation.request': { cells: { renter: 'Party', landlord: 'Party' }, money: true, derived: true },
  'cancellation.answer': { cells: { landlord: 'Party' }, money: true, derived: true },
  'deal.view': { cells: { ...bothSides, case_reviewer: 'Y', case_lead: 'Y', finance_ops: 'Y', admin: 'Y' }, record: true, derived: true },
  'deal.search': { cells: { case_reviewer: 'Y', case_lead: 'Y', finance_ops: 'Y', support: 'Y', admin: 'Y' }, record: true },
  'payment_report.view': { cells: { case_reviewer: 'Y', case_lead: 'Y', finance_ops: 'Y', admin: 'Y' }, record: true },
  /** The two people who approve a resolution must differ; the service and the database both check. */
  'reconciliation.view': { cells: { finance_ops: 'Y', admin: 'Y' }, record: true, derived: true },
  'reconciliation.resolve': { cells: { finance_ops: 'Y' }, money: true, derived: true },
} as const satisfies Record<string, Row>;

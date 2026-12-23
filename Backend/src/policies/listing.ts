import type { Row } from './types.js';

const everyone = { renter: 'Y', landlord: 'Y', agent: 'Y', agency_owner: 'Y', case_reviewer: 'Y', case_lead: 'Y', listing_reviewer: 'Y', finance_ops: 'Y', support: 'Y', admin: 'Y' } as const;

export const listingPolicies = {
  'listing.browse': { cells: everyone },
  'listing.view_early_access': { cells: { renter: { basis: 'Y', when: 'pass_holder' }, case_reviewer: 'Y', case_lead: 'Y', admin: 'Y' }, denied: { landlord: 'NOT_FOUND', agent: 'NOT_FOUND', agency_owner: 'NOT_FOUND' } },
  'listing.create': { cells: { landlord: 'Y' } },
  'listing.edit_core': { cells: { landlord: 'Own' } }, // rent, address, deposit, private minimum
  'listing.edit_content': { cells: { landlord: 'Own', agent: { basis: 'Mand', when: 'in_scope' }, agency_owner: 'Mand' } },
  'listing.view_private_minimum': { cells: { landlord: 'Own' } },
  'listing.change_availability': { cells: { landlord: 'Own' } }, // pause, resume, delete
  /** The owner's side of a listing: the full record, its statistics and its edit log. */
  'listing.manage': { cells: { landlord: 'Own', agent: 'Mand', agency_owner: 'Mand' }, derived: true },
  'listing.confirm_availability': { cells: { landlord: 'Own', agent: 'Mand', agency_owner: 'Mand' }, derived: true }, // 8.3
  /** Opening one to review it shows the address and the documents' checks, so it is audited. */
  'listing.view_for_review': { cells: { listing_reviewer: 'Y' }, record: true, derived: true },
  'listing.review': { cells: { listing_reviewer: 'Y' } },
} as const satisfies Record<string, Row>;

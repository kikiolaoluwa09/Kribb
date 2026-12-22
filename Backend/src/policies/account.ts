import type { Row } from './types.js';

export const accountPolicies = {
  'payout_account.change': { cells: { landlord: 'Own', agent: 'Own', agency_owner: 'Own' }, money: true },
  'payout.view': { cells: { landlord: 'Own', agent: 'Own', agency_owner: 'Own', finance_ops: 'Y', admin: 'Y' }, record: true, derived: true },
  'plan.buy': {
    cells: {
      renter: { basis: 'Y', when: 'renter_product' }, landlord: { basis: 'Y', when: 'landlord_product' },
      agent: { basis: 'Y', when: 'agent_product' }, agency_owner: { basis: 'Y', when: 'agency_product' },
    },
    money: true,
  },
  'report.view_agents': { cells: { landlord: { basis: 'Own', when: 'plan_allows' } } }, // agent reports (Pro)
  'crm.view': { cells: { agent: { basis: 'Own', when: 'plan_allows' }, agency_owner: { basis: 'Own', when: 'plan_allows' } } }, // team view needs Premium
  'review.post': { cells: { renter: { basis: 'Party', when: 'completed_unreviewed' }, landlord: { basis: 'Party', when: 'completed_unreviewed' } } },
  'review.reply': { cells: { agent: { basis: 'Own', when: 'not_replied' }, agency_owner: { basis: 'Own', when: 'not_replied' } } },
  'review.hide': { cells: { admin: 'Y' } },
  'account.data_request': { cells: { renter: 'Own', landlord: 'Own', agent: 'Own', agency_owner: 'Own' } },
  'config.propose': { cells: { admin: 'Y' } },
  'config.approve': { cells: { admin: { basis: 'Y', when: 'not_maker' } }, derived: true },
} as const satisfies Record<string, Row>;

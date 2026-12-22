import type { Bps, Kobo } from '../../src/contracts/index.js';
import { bps, kobo } from '../../src/platform/money/index.js';

/** The worked deal. Prompts 04, 05, 06 and 13 must produce exactly these figures. */
export const WORKED_DEAL = {
  annualRent: kobo(240_000_000),
  cautionDeposit: kobo(10_000_000),
  rates: { agentCommission: bps(1000), renterServiceFee: bps(200), landlordFee: bps(150) },
  lines: {
    annual_rent: { amount: kobo(240_000_000), payer: 'renter', recipient: 'landlord' },
    agent_commission: { amount: kobo(24_000_000), payer: 'renter', recipient: 'agent' },
    renter_service_fee: { amount: kobo(4_800_000), payer: 'renter', recipient: 'kribb' },
    caution_deposit: { amount: kobo(10_000_000), payer: 'renter', recipient: 'landlord' },
    landlord_fee: { amount: kobo(-3_600_000), payer: 'landlord', recipient: 'kribb' },
  },
  renterPays: kobo(278_800_000),
  landlordReceives: kobo(246_400_000),
  agentReceives: kobo(24_000_000),
  kribbReceives: kobo(8_400_000),
} as const;

interface DirectCase { plan: 'free' | 'plus' | 'pro'; feeBps: Bps; fee: Kobo; landlordReceives: Kobo; kribbReceives: Kobo }
/** Same rent and deposit, no agent: no commission and no renter fee. */
export const DIRECT_DEAL = {
  annualRent: WORKED_DEAL.annualRent,
  cautionDeposit: WORKED_DEAL.cautionDeposit,
  renterPays: kobo(250_000_000),
  byPlan: [
    { plan: 'free', feeBps: bps(400), fee: kobo(9_600_000), landlordReceives: kobo(240_400_000), kribbReceives: kobo(9_600_000) },
    { plan: 'plus', feeBps: bps(300), fee: kobo(7_200_000), landlordReceives: kobo(242_800_000), kribbReceives: kobo(7_200_000) },
    { plan: 'pro', feeBps: bps(200), fee: kobo(4_800_000), landlordReceives: kobo(245_200_000), kribbReceives: kobo(4_800_000) },
  ] satisfies DirectCase[],
} as const;

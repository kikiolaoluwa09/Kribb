import type { Bps, Kobo, LineCode, Party, TermsLine, TermsView, Uuid } from '../../contracts/index.js';
import { ZERO, add, applyBps, kobo, negate, sum } from '../../platform/money/index.js';

export interface FeeInput {
  dealId: Uuid; version: number; annualRent: Kobo; cautionDeposit: Kobo;
  /** null when no agent earns on this deal: then there is no commission and no renter fee, not zero ones. */
  mandate: { commissionBps: Bps; commissionPayer: 'renter' | 'landlord' } | null;
  rates: { renterServiceFee: Bps; landlordAgentDeal: Bps; landlordDirect: Bps; commissionCap: Bps | null };
  /** FeeVatPolicy.extraLines. Given Kribb's own fee lines. */
  extraLines?: (feeLines: TermsLine[]) => TermsLine[];
  configSnapshot?: unknown;
}

/** For whoever runs Kribb, not for the people in the deal: a mandate or a config value has to change (G-33). */
export class CommissionAboveCapError extends Error {
  constructor(readonly commissionBps: Bps, readonly capBps: Bps) {
    super(`terms not built: the mandate's commission of ${commissionBps} bps is above fees.commission_cap_bps (${capBps} bps)`);
    this.name = 'CommissionAboveCapError';
  }
}

const LABELS: Record<Exclude<LineCode, 'fee_vat'>, string> = {
  annual_rent: 'Annual rent', agent_commission: 'Agent commission', renter_service_fee: 'Kribb service fee', caution_deposit: 'Caution deposit', landlord_fee: 'Kribb landlord fee',
};
const fixed = (code: 'annual_rent' | 'caution_deposit', amount: Kobo): TermsLine =>
  ({ code, label: LABELS[code], amount, basis: { kind: 'fixed' }, payer: 'renter', recipient: 'landlord', refundable: code === 'caution_deposit' }); // G-36
/** What a landlord pays is taken from what they receive, so it is a negative line. */
const share = (code: 'agent_commission' | 'renter_service_fee' | 'landlord_fee', rent: Kobo, bps: Bps, payer: 'renter' | 'landlord', recipient: Party): TermsLine => {
  const amount = applyBps(rent, bps);
  return { code, label: LABELS[code], amount: payer === 'landlord' ? negate(amount) : amount, basis: { kind: 'bps', bps, of: 'annual_rent' }, payer, recipient, refundable: false };
};

export const magnitude = (amount: Kobo): Kobo => (amount < 0 ? negate(amount) : amount);

/** Sums rounded lines and never rounds a total. Refuses lines that don't add up, wherever they came from. */
export const totalsOf = (lines: readonly TermsLine[]): Pick<TermsView, 'renterTotal' | 'landlordNet' | 'agentNet' | 'kribbTotal'> => {
  for (const l of lines) {
    kobo(l.amount);
    const signed = l.payer === 'renter' ? l.amount >= 0 : l.payer === 'landlord' && l.amount <= 0;
    if (!signed || l.recipient === l.payer || l.recipient === 'renter') throw new RangeError(`terms line ${l.code} has the wrong payer, recipient or sign`);
  }
  const received = (by: Party) => sum(lines.filter((l) => l.recipient === by).map((l) => magnitude(l.amount)));
  const renterTotal = sum(lines.filter((l) => l.payer === 'renter').map((l) => l.amount));
  const landlordNet = add(received('landlord'), sum(lines.filter((l) => l.payer === 'landlord').map((l) => l.amount)));
  const [agentNet, kribbTotal] = [received('agent'), received('kribb')];
  if (landlordNet < 0) throw new RangeError('fees are more than the landlord would receive');
  if (add(landlordNet, agentNet, kribbTotal) !== renterTotal) throw new RangeError('terms do not balance');
  return { renterTotal, landlordNet, agentNet, kribbTotal };
};

/** The whole price of a deal, worked out from what it is given and nothing else. */
export const computeTerms = (i: FeeInput): TermsView => {
  const { mandate, rates } = i;
  if (i.annualRent <= 0 || i.cautionDeposit < 0) throw new RangeError('rent must be positive and the deposit not negative');
  if (mandate && rates.commissionCap !== null && mandate.commissionBps > rates.commissionCap) throw new CommissionAboveCapError(mandate.commissionBps, rates.commissionCap);
  const renterFee = mandate ? [share('renter_service_fee', i.annualRent, rates.renterServiceFee, 'renter', 'kribb')] : [];
  const landlordFee = share('landlord_fee', i.annualRent, mandate ? rates.landlordAgentDeal : rates.landlordDirect, 'landlord', 'kribb');
  const lines: TermsLine[] = [
    fixed('annual_rent', i.annualRent),
    ...(mandate ? [share('agent_commission', i.annualRent, mandate.commissionBps, mandate.commissionPayer, 'agent')] : []),
    ...renterFee, fixed('caution_deposit', i.cautionDeposit), landlordFee,
  ];
  lines.push(...(i.extraLines?.([...renterFee, landlordFee]) ?? []));
  return { dealId: i.dealId, version: i.version, status: 'pending_landlord', lines, ...totalsOf(lines), configSnapshot: i.configSnapshot ?? null, agreementDocKey: null };
};

export const amountOf = (lines: readonly TermsLine[], code: LineCode): Kobo => sum([ZERO, ...lines.filter((l) => l.code === code).map((l) => l.amount)]);

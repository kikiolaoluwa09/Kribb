import { z } from 'zod';
import type { Kobo, MandateView, TermsLine, TermsView, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { bps, kobo } from '../../platform/money/index.js';
import { computeTerms, magnitude, type FeeInput } from './fee-engine.js';

const money = z.int().transform((n) => kobo(n));
const rate = z.int().transform((n) => bps(n));
const when = z.iso.datetime();
const dated = z.object({ bps: rate, effective_from: when });
const payer = z.enum(['renter', 'landlord']);
const line = z.object({
  code: z.enum(['annual_rent', 'agent_commission', 'renter_service_fee', 'caution_deposit', 'landlord_fee', 'fee_vat']), label: z.string(), amount: money,
  basis: z.union([z.object({ kind: z.literal('fixed') }), z.object({ kind: z.literal('bps'), bps: rate, of: z.literal('annual_rent') })]),
  payer: z.enum(['renter', 'landlord', 'agent', 'kribb']), recipient: z.enum(['renter', 'landlord', 'agent', 'kribb']), refundable: z.boolean(),
});
/** Everything a version was worked out from. Never add the landlord's private minimum (R9). */
const snapshot = z.object({
  format: z.literal(1), priced_at: when, annual_rent: money, caution_deposit: money,
  mandate: z.object({ id: z.uuid(), commission_bps: rate, commission_payer: payer, effective_from: z.iso.date() }).nullable(),
  landlord_plan: z.string(),
  rates: z.object({ renter_service_fee: dated, landlord_agent_deal: dated, landlord_direct: dated, commission_cap: z.object({ bps: rate.nullable(), effective_from: when }) }),
  vat: z.object({
    treatment: z.string(), effective_from: when, rate_effective_from: when,
    lines: z.array(z.object({ code: z.enum(['renter_service_fee', 'landlord_fee']), gross: money, net: money, vat: money, vat_bps: rate })),
  }),
  /** Kept as they were, because only the policy of that day could work them out again. */
  extra_lines: z.array(line),
});
type Snapshot = z.output<typeof snapshot>;

/** Stored lines, checked on the way out. */
export const readLines = (stored: unknown): TermsLine[] => z.array(line).parse(stored);

/** Gives the same figures as the day it was priced, whatever config, plans and policies say now. */
export const recompute = (dealId: Uuid, version: number, stored: unknown): TermsView => {
  const s = snapshot.parse(stored);
  return computeTerms({
    dealId, version, annualRent: s.annual_rent, cautionDeposit: s.caution_deposit,
    mandate: s.mandate && { commissionBps: s.mandate.commission_bps, commissionPayer: s.mandate.commission_payer },
    rates: { renterServiceFee: s.rates.renter_service_fee.bps, landlordAgentDeal: s.rates.landlord_agent_deal.bps, landlordDirect: s.rates.landlord_direct.bps, commissionCap: s.rates.commission_cap.bps },
    extraLines: () => s.extra_lines, configSnapshot: stored,
  });
};

export interface PriceInput { dealId: Uuid; version: number; landlordId: Uuid; annualRent: Kobo; cautionDeposit: Kobo; mandate: MandateView | null }
/** Prices a deal at this moment (G-35) and records what that rested on. */
export const priceNow = async (ctx: AppContext, i: PriceInput, tx: Tx): Promise<TermsView> => {
  const at = ctx.clock.now();
  const { config, ports, openPolicies: { feeVat } } = ctx;
  const [serviceFee, agentDeal, directTable, cap, vatPolicy, vatRate] = [
    await config.getEntry('fees.renter_service_fee_bps', at), await config.getEntry('fees.landlord_agent_deal_bps', at), await config.getEntry('fees.direct_bps', at),
    await config.getEntry('fees.commission_cap_bps', at), await config.getEntry('policy.fee_vat', at), await config.getEntry('vat.rate_bps', at),
  ];
  const { plan } = await ports.entitlements.planFor(i.landlordId, 'landlord', at, tx);
  const direct = await ports.entitlements.directFeeBps(i.landlordId, at, tx);
  const input: FeeInput = {
    dealId: i.dealId, version: i.version, annualRent: i.annualRent, cautionDeposit: i.cautionDeposit, mandate: i.mandate,
    rates: { renterServiceFee: serviceFee.value, landlordAgentDeal: agentDeal.value, landlordDirect: direct, commissionCap: cap.value },
  };
  let feeLines: TermsLine[] = [];
  let extra: TermsLine[] = [];
  const terms = computeTerms({ ...input, extraLines: (lines) => { feeLines = lines; return (extra = feeVat.extraLines(lines, at)); } });
  const vatLines = feeLines.map((l) => {
    const code = l.code === 'renter_service_fee' ? 'renter_service_fee' as const : 'landlord_fee' as const;
    return { code, ...feeVat.breakdown(magnitude(l.amount), code, at) };
  });
  const entry = <T>(value: T, e: { effectiveFrom: Date }) => ({ bps: value, effective_from: e.effectiveFrom.toISOString() });
  const configSnapshot: Snapshot = {
    format: 1, priced_at: at.toISOString(), annual_rent: i.annualRent, caution_deposit: i.cautionDeposit,
    mandate: i.mandate && { id: i.mandate.id, commission_bps: i.mandate.commissionBps, commission_payer: i.mandate.commissionPayer, effective_from: i.mandate.startsOn },
    landlord_plan: plan,
    rates: { renter_service_fee: entry(serviceFee.value, serviceFee), landlord_agent_deal: entry(agentDeal.value, agentDeal), landlord_direct: entry(direct, directTable), commission_cap: entry(cap.value, cap) },
    vat: {
      treatment: vatLines[0]?.treatment ?? vatPolicy.value.treatment, effective_from: vatPolicy.effectiveFrom.toISOString(), rate_effective_from: vatRate.effectiveFrom.toISOString(),
      lines: vatLines.map((v) => ({ code: v.code, gross: v.gross, net: v.net, vat: v.vat, vat_bps: v.vatBps })),
    },
    extra_lines: extra,
  };
  return { ...terms, configSnapshot };
};

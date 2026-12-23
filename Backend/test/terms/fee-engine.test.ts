import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { TermsLine } from '../../src/contracts/index.js';
import { CommissionAboveCapError, computeTerms, totalsOf, type FeeInput } from '../../src/modules/terms/fee-engine.js';
import { yearFrom } from '../../src/modules/terms/store.js';
import { add, applyBps, bps, kobo, negate } from '../../src/platform/money/index.js';
import { DIRECT_DEAL, WORKED_DEAL } from '../fixtures/worked-deal.js';

const dealId = '01900000-0000-7000-8000-000000000001';
const input = (more: Partial<FeeInput> = {}): FeeInput => ({
  dealId, version: 1, annualRent: WORKED_DEAL.annualRent, cautionDeposit: WORKED_DEAL.cautionDeposit, mandate: { commissionBps: bps(1000), commissionPayer: 'renter' },
  rates: { renterServiceFee: bps(200), landlordAgentDeal: bps(150), landlordDirect: bps(400), commissionCap: null }, ...more,
});
const withRates = (more: Partial<FeeInput['rates']>, rest: Partial<FeeInput> = {}) => input({ ...rest, rates: { ...input().rates, ...more } });
const line = (lines: TermsLine[], code: string) => lines.find((l) => l.code === code);

describe('fee engine', () => {
  it.each(Object.entries(WORKED_DEAL.lines))('[R6][R8][FR-9.9] the worked deal has the exact %s line', (code, expected) => {
    expect(line(computeTerms(input()).lines, code)).toMatchObject(expected);
  });
  it('[R6][R8][FR-9.9] the worked deal has the exact totals, in kobo', () => {
    const t = computeTerms(input());
    expect(t.lines.map((l) => l.code)).toEqual(['annual_rent', 'agent_commission', 'renter_service_fee', 'caution_deposit', 'landlord_fee']);
    expect(t).toMatchObject({ renterTotal: 278_800_000, landlordNet: 246_400_000, agentNet: 24_000_000, kribbTotal: 8_400_000 });
  });
  it.each(DIRECT_DEAL.byPlan)('[R6][FR-9.9] a direct deal on the $plan plan', ({ feeBps, fee, landlordReceives, kribbReceives }) => {
    const t = computeTerms(withRates({ landlordDirect: feeBps }, { mandate: null }));
    expect(t.lines.map((l) => l.code)).toEqual(['annual_rent', 'caution_deposit', 'landlord_fee']); // no zero lines
    expect(line(t.lines, 'landlord_fee')!.amount).toBe(negate(fee));
    expect(t).toMatchObject({ renterTotal: DIRECT_DEAL.renterPays, landlordNet: landlordReceives, agentNet: 0, kribbTotal: kribbReceives });
  });
  it('[R8] every line says who pays, who receives, how it was worked out and whether it comes back', () => {
    const { lines } = computeTerms(input());
    for (const l of lines) expect(Object.keys(l).sort()).toEqual(['amount', 'basis', 'code', 'label', 'payer', 'recipient', 'refundable']);
    expect(lines.filter((l) => l.refundable).map((l) => l.code)).toEqual(['caution_deposit']); // G-36
    expect(line(lines, 'agent_commission')!.basis).toEqual({ kind: 'bps', bps: 1000, of: 'annual_rent' });
  });
  it('[R6] the landlord can pay the commission, at 500 bps under the coming law (G-33)', () => {
    const t = computeTerms(withRates({ commissionCap: bps(500) }, { mandate: { commissionBps: bps(500), commissionPayer: 'landlord' } }));
    expect(line(t.lines, 'agent_commission')).toMatchObject({ amount: -12_000_000, payer: 'landlord', recipient: 'agent' });
    expect(t).toMatchObject({ renterTotal: 254_800_000, landlordNet: 234_400_000, agentNet: 12_000_000, kribbTotal: 8_400_000 });
  });
  it('[R6] a commission above the cap is refused, not reduced', () => {
    expect(() => computeTerms(withRates({ commissionCap: bps(999) }))).toThrow(CommissionAboveCapError);
    expect(() => computeTerms(withRates({ commissionCap: bps(999) }))).toThrow(/1000 bps is above fees.commission_cap_bps \(999 bps\)/);
    expect(computeTerms(withRates({ commissionCap: bps(1000) })).agentNet).toBe(24_000_000);
  });
  it.each([
    // rent, commission 10%, service fee 2%, landlord fee 1.5%: each half goes up, line by line
    [5, 1, 0, 0], [25, 3, 1, 0], [33, 3, 1, 0], [100_000_033, 10_000_003, 2_000_001, 1_500_000], [123_456_725, 12_345_673, 2_469_135, 1_851_851],
  ])('[FR-9.9] rounds each line half up for a rent of %i kobo', (rent, commission, fee, landlordFee) => {
    const t = computeTerms(input({ annualRent: kobo(rent), cautionDeposit: kobo(0) }));
    expect([t.agentNet, line(t.lines, 'renter_service_fee')!.amount, line(t.lines, 'landlord_fee')!.amount]).toEqual([commission, fee, negate(kobo(landlordFee))]);
    expect(t.renterTotal).toBe(rent + commission + fee);
  });
  it('[FR-9.9][R6] balances to the kobo for any rent, deposit and rates', async () => {
    const rate = fc.integer({ min: 0, max: 3_000 }).map((n) => bps(n));
    await fc.assert(fc.property(
      fc.integer({ min: 1, max: 50_000_000_000 }), fc.integer({ min: 0, max: 50_000_000_000 }), fc.option(fc.record({ commissionBps: rate, commissionPayer: fc.constantFrom('renter' as const, 'landlord' as const) })), rate, rate, rate,
      (rent, deposit, mandate, renterServiceFee, landlordAgentDeal, landlordDirect) => {
        const t = computeTerms(input({ annualRent: kobo(rent), cautionDeposit: kobo(deposit), mandate, rates: { renterServiceFee, landlordAgentDeal, landlordDirect, commissionCap: null } }));
        expect(add(t.landlordNet, t.agentNet, t.kribbTotal)).toBe(t.renterTotal);
        for (const n of [...t.lines.map((l) => l.amount), t.renterTotal, t.landlordNet, t.agentNet, t.kribbTotal]) expect(Number.isSafeInteger(n)).toBe(true);
        expect(t.lines.some((l) => l.code === 'agent_commission' || l.code === 'renter_service_fee')).toBe(mandate !== null);
      },
    ), { numRuns: 500 });
  });
  it('refuses lines that could not be charged, whichever policy added them', () => {
    const extra = (more: Partial<TermsLine>) => () => computeTerms(input({ extraLines: () => [{ code: 'fee_vat', label: 'VAT', amount: kobo(5), basis: { kind: 'fixed' }, payer: 'renter', recipient: 'kribb', refundable: false, ...more }] }));
    expect(extra({})().kribbTotal).toBe(8_400_005);
    for (const bad of [{ amount: kobo(-5) }, { payer: 'landlord' as const }, { recipient: 'renter' as const }, { payer: 'agent' as const }]) expect(extra(bad)).toThrow(/wrong payer/);
    expect(() => totalsOf([{ code: 'annual_rent', label: '', amount: 1.5 as never, basis: { kind: 'fixed' }, payer: 'renter', recipient: 'landlord', refundable: false }])).toThrow(/safe integer/);
    expect(() => computeTerms(withRates({ landlordDirect: bps(10_000) }, { mandate: null, cautionDeposit: kobo(0) }))).not.toThrow();
    expect(() => computeTerms(withRates({ landlordAgentDeal: bps(10_000) }, { mandate: { commissionBps: bps(1000), commissionPayer: 'landlord' }, cautionDeposit: kobo(0) }))).toThrow(/more than the landlord/);
    expect(() => computeTerms(input({ annualRent: kobo(0) }))).toThrow(/rent must be positive/);
  });
  it('gives Kribb’s own fee lines, and only those, to the VAT policy', () => {
    let seen: TermsLine[] = [];
    computeTerms(input({ extraLines: (l) => { seen = l; return []; } }));
    expect(seen.map((l) => l.code)).toEqual(['renter_service_fee', 'landlord_fee']);
    expect(seen[0]!.amount).toBe(applyBps(WORKED_DEAL.annualRent, bps(200)));
  });
  it.each([['2027-01-15', '2028-01-14'], ['2027-01-01', '2027-12-31'], ['2028-02-29', '2029-02-28'], ['2027-03-01', '2028-02-29']])('a tenancy from %s is a year, to %s', (from, to) => { expect(yearFrom(from)).toBe(to); });
});

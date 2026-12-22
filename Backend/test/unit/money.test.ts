import { ESLint } from 'eslint';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ZERO, add, allocate, applyBps, bps, displayNaira, kobo, koboFromDb, naira, negate, parseMoneyIn, splitInclusive, subtract, sum, toWire } from '../../src/platform/money/index.js';
import { DIRECT_DEAL, WORKED_DEAL } from '../fixtures/worked-deal.js';

describe('money', () => {
  it('rejects fractions, unsafe integers and NaN', () => {
    for (const bad of [0.1, 1.5, NaN, Infinity, 2 ** 53, '1' as never]) {
      expect(() => kobo(bad)).toThrow(RangeError);
      expect(() => bps(bad)).toThrow(RangeError);
    }
    expect(() => bps(-1)).toThrow(RangeError);
    expect(() => add(kobo(Number.MAX_SAFE_INTEGER), kobo(1))).toThrow(RangeError);
    expect(Object.is(negate(ZERO), 0)).toBe(true);
  });
  it('rounds half up at exactly .5', () => {
    expect(applyBps(kobo(50), bps(100))).toBe(1); // 0.5
    expect(applyBps(kobo(49), bps(100))).toBe(0); // 0.49
    expect(applyBps(kobo(150), bps(100))).toBe(2); // 1.5
    expect(applyBps(kobo(250), bps(100))).toBe(3); // 2.5, where banker's rounding gives 2
    expect(() => applyBps(kobo(-1), bps(100))).toThrow(RangeError);
  });
  it('is exact for values where floats are not', () => {
    expect(applyBps(kobo(9_007_199_254_740_991), bps(10_000))).toBe(9_007_199_254_740_991);
    expect(applyBps(kobo(9_007_199_254_740_991), bps(1))).toBe(900_719_925_474); // ...474.0991
    expect(koboFromDb('278800000')).toBe(278_800_000);
    expect(koboFromDb(null)).toBe(0);
  });
  it('agrees with exact arithmetic for any amount and rate', async () => {
    await fc.assert(fc.property(fc.integer({ min: 0, max: 50_000_000_000 }), fc.nat(10_000), (a, r) => {
      const exact = (BigInt(a) * BigInt(r) * 2n + 10_000n) / 20_000n;
      expect(BigInt(applyBps(kobo(a), bps(r)))).toBe(exact);
    }));
  });
  it('parts of a split always sum to the whole, and none is negative', async () => {
    await fc.assert(fc.property(fc.integer({ min: 0, max: 50_000_000_000 }), fc.array(fc.nat(10_000), { minLength: 1, maxLength: 8 }).filter((w) => w.some((x) => x > 0)), (a, weights) => {
      const parts = allocate(kobo(a), weights);
      expect(sum(parts)).toBe(a);
      expect(parts.every((p) => p >= 0)).toBe(true);
    }));
    await fc.assert(fc.property(fc.integer({ min: 0, max: 50_000_000_000 }), fc.nat(10_000), (a, r) => {
      const { net, tax } = splitInclusive(kobo(a), bps(r));
      expect(add(net, tax)).toBe(a);
    }));
    expect(() => allocate(kobo(1), [0, 0])).toThrow(RangeError);
    expect(() => allocate(kobo(1), [-1, 2])).toThrow(RangeError);
  });
  it('formats naira, showing kobo only when there is some', () => {
    expect(toWire(naira(2_400_000))).toEqual({ amount: 240_000_000, currency: 'NGN', display: '₦2,400,000' });
    expect(displayNaira(kobo(100_050))).toBe('₦1,000.50');
    expect(displayNaira(kobo(5))).toBe('₦0.05');
    expect(displayNaira(negate(naira(36_000)))).toBe('−₦36,000');
  });
  it('accepts only whole naira from clients, up to ₦500,000,000', () => {
    expect(parseMoneyIn(50_000_000_000)).toBe(50_000_000_000);
    for (const bad of [0, -100, 150, 100.5, 50_000_000_100, '100', null]) expect(() => parseMoneyIn(bad)).toThrow();
  });
});

describe('worked deal', () => {
  it('has figures that add up in every version', () => {
    const { lines, rates, annualRent } = WORKED_DEAL;
    expect(applyBps(annualRent, rates.agentCommission)).toBe(lines.agent_commission.amount);
    expect(applyBps(annualRent, rates.renterServiceFee)).toBe(lines.renter_service_fee.amount);
    expect(negate(applyBps(annualRent, rates.landlordFee))).toBe(lines.landlord_fee.amount);
    expect(sum(Object.values(lines).filter((l) => l.payer === 'renter').map((l) => l.amount))).toBe(WORKED_DEAL.renterPays);
    expect(add(WORKED_DEAL.landlordReceives, WORKED_DEAL.agentReceives, WORKED_DEAL.kribbReceives)).toBe(WORKED_DEAL.renterPays);
    for (const c of DIRECT_DEAL.byPlan) {
      expect(applyBps(annualRent, c.feeBps)).toBe(c.fee);
      expect(subtract(DIRECT_DEAL.renterPays, c.fee)).toBe(c.landlordReceives);
      expect(add(c.landlordReceives, c.kribbReceives)).toBe(DIRECT_DEAL.renterPays);
    }
  });
});

describe('money lint rule', () => {
  // When CI=true the parser reads files from disk and ignores the text it is given, so that has to be off here.
  const eslint = new ESLint({ overrideConfig: { languageOptions: { parserOptions: { disallowAutomaticSingleRunInference: true } } } });
  const lint = async (body: string) => {
    const code = `import { kobo, bps, applyBps } from '../../src/platform/money/index.js';\nimport type { Kobo } from '../../src/contracts/index.js';\nconst rent = kobo(100); const rate = bps(10); export const total: number[] = [rent, applyBps(rent, rate)];\n${body}\n`;
    const [r] = await eslint.lintText(code, { filePath: 'test/fixtures/worked-deal.ts' });
    return r!.messages.map((m) => m.ruleId);
  };
  it('fails on float or raw arithmetic with money', async () => {
    const cases: [string, string][] = [
      ['export const a = rent * 0.02;', 'kribb/no-raw-money-math'],
      ['export const a = rent + 1;', 'kribb/no-raw-money-math'],
      ['export const a = kobo(100 * 0.02);', 'kribb/no-raw-money-math'],
      ['export const a = kobo(0.5);', 'kribb/no-raw-money-math'],
      ['export const a = Math.round(rent);', 'kribb/no-raw-money-math'],
      ['let b: number = 0; b += rate; export { b };', 'kribb/no-raw-money-math'],
      ['export const a = 5 as Kobo;', 'no-restricted-syntax'],
    ];
    for (const [body, rule] of cases) expect(await lint(body), body).toContain(rule);
    expect(await lint('export const fine = rent > kobo(5) ? [1 + 1] : [];')).toEqual(['@typescript-eslint/no-unused-vars']);
  }, 60_000);
});

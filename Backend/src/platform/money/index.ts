import { z } from 'zod';
import type { Bps, Kobo } from '../../contracts/index.js';

/**
 * The only file allowed to do arithmetic on money. Everywhere else calls these helpers, which the
 * `kribb/no-raw-money-math` lint rule enforces. Results go through kobo(), so an overflow throws.
 */
export type { Bps, Kobo };

const BPS_ONE = 10_000n;
export const MAX_MONEY_IN = 50_000_000_000; // ₦500,000,000

const safeInteger = (n: number, what: string): number => {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new RangeError(`${what} must be a safe integer`);
  return n === 0 ? 0 : n; // no negative zero
};

export const kobo = (n: number): Kobo => safeInteger(n, 'kobo') as Kobo;
export const bps = (n: number): Bps => {
  if (safeInteger(n, 'bps') < 0) throw new RangeError('bps must not be negative');
  return n as Bps;
};
export const naira = (n: number): Kobo => kobo(safeInteger(n, 'naira') * 100);
/** For SUM() results, which Postgres returns as numeric strings. */
export const koboFromDb = (v: string | number | bigint | null): Kobo => kobo(Number(v ?? 0));

export const ZERO = kobo(0);
export const add = (...parts: Kobo[]): Kobo => kobo(parts.reduce<number>((a, b) => safeInteger(a + b, 'sum'), 0));
export const sum = (parts: readonly Kobo[]): Kobo => add(...parts);
export const subtract = (a: Kobo, b: Kobo): Kobo => kobo(a - b);
export const negate = (a: Kobo): Kobo => kobo(0 - a);
export const minKobo = (a: Kobo, b: Kobo): Kobo => (a < b ? a : b);
export const minBps = (a: Bps, b: Bps): Bps => (a < b ? a : b);

/** floor((n + d/2) / d) for non-negative n: round half up. */
const divHalfUp = (n: bigint, d: bigint): bigint => (2n * n + d) / (2n * d);
const nonNegative = (a: Kobo): bigint => {
  if (kobo(a) < 0) throw new RangeError('amount must not be negative');
  return BigInt(a);
};

/** Rate of an amount, rounded half up to the nearest kobo. Round per line, then sum; never round a total. */
export const applyBps = (amount: Kobo, rate: Bps): Kobo =>
  kobo(Number(divHalfUp(nonNegative(amount) * BigInt(bps(rate)), BPS_ONE)));

/** Splits a tax-inclusive amount. net + tax always equals gross. */
export const splitInclusive = (gross: Kobo, rate: Bps): { net: Kobo; tax: Kobo } => {
  const net = kobo(Number(divHalfUp(nonNegative(gross) * BPS_ONE, BPS_ONE + BigInt(bps(rate)))));
  return { net, tax: subtract(gross, net) };
};

/**
 * Shares an amount in proportion to `weights`. Rounds the running total instead of each part,
 * so the parts always add up to the whole and none is negative.
 */
export const allocate = (whole: Kobo, weights: readonly number[]): Kobo[] => {
  const w = weights.map((x) => {
    if (safeInteger(x, 'weight') < 0) throw new RangeError('weight must not be negative');
    return BigInt(x);
  });
  const total = w.reduce((a, b) => a + b, 0n);
  if (total === 0n) throw new RangeError('weights must not all be zero');
  const amount = nonNegative(whole);
  let running = 0n;
  let given = 0n;
  return w.map((x) => {
    running += x;
    const upTo = divHalfUp(amount * running, total);
    const part = upTo - given;
    given = upTo;
    return kobo(Number(part));
  });
};

export interface WireMoney { amount: number; currency: 'NGN'; display: string }

export const displayNaira = (amount: Kobo): string => {
  const abs = Math.abs(kobo(amount));
  const whole = Math.trunc(abs / 100).toLocaleString('en-NG', { maximumFractionDigits: 0 });
  const rest = abs % 100;
  return `${amount < 0 ? '−' : ''}₦${whole}${rest ? `.${String(rest).padStart(2, '0')}` : ''}`;
};
/** 750 → "7.5%" */
export const displayBps = (rate: Bps): string => `${rate / 100}%`;
export const toWire = (amount: Kobo): WireMoney => ({ amount: kobo(amount), currency: 'NGN', display: displayNaira(amount) });

/** Money a client may send, such as a rent or an offer: whole naira, positive, up to ₦500,000,000. */
export const moneyIn = z.int().positive().multipleOf(100).max(MAX_MONEY_IN).transform((n) => kobo(n));
export const parseMoneyIn = (input: unknown): Kobo => moneyIn.parse(input);
export const wireMoney = z.object({ amount: z.int(), currency: z.literal('NGN'), display: z.string() }).meta({ id: 'Money' });

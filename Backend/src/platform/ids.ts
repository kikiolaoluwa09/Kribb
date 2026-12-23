import { uuidv7 } from 'uuidv7';
import { sql } from 'drizzle-orm';
import type { Tx, Uuid } from '../contracts/index.js';
import { lagosDate } from './time/index.js';
import { q } from './db/index.js';

/** Every primary key is a UUID v7 made here. */
export const newId = (): Uuid => uuidv7();

const next = async (tx: Tx, sequence: string): Promise<string> => {
  const { rows } = await q(tx).execute<{ n: string }>(sql`SELECT nextval(${sequence}::regclass)::text AS n`);
  return rows[0]!.n;
};
export const references = {
  /** KRB-YYYY-NNNNNN */
  deal: async (tx: Tx, now: Date) => `KRB-${lagosDate(now).slice(0, 4)}-${(await next(tx, 'core.deal_ref_seq')).padStart(6, '0')}`,
  /** KRB-C-NNNN */
  case: async (tx: Tx) => `KRB-C-${(await next(tx, 'ops.case_ref_seq')).padStart(4, '0')}`,
  /** KRB-SUB-NNNNN */
  pass: async (tx: Tx) => `KRB-SUB-${(await next(tx, 'money.sub_ref_seq')).padStart(5, '0')}`,
  /** KRB-R-NNNNNN */
  receipt: async (tx: Tx) => `KRB-R-${(await next(tx, 'money.receipt_ref_seq')).padStart(6, '0')}`,
  /** PAY-NNNNN */
  payout: async (tx: Tx) => `PAY-${(await next(tx, 'money.pay_ref_seq')).padStart(5, '0')}`,
};

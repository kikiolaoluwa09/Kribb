import { sql, type SQL } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { schema } from '../../platform/db/index.js';

const l = schema.listings;
export interface PriceLines { commission: SQL<string>; renterFee: SQL<string>; total: SQL<string> }

/**
 * What a renter would pay in all, as SQL, so filters, sorting and cards use the same figure without asking another module for each row.
 * With an agent: rent, deposit, the commission if the renter pays it, and the renter fee. Without: rent and deposit.
 * Each line is rounded half up on its own, like platform/money's applyBps(); a test compares the two. The deal's own terms (04) decide what is charged.
 */
export const priceLines = async (ctx: Pick<AppContext, 'config' | 'clock'>): Promise<PriceLines> => {
  const now = ctx.clock.now();
  const [fee, cap] = await Promise.all([ctx.config.getConfig('fees.renter_service_fee_bps', now), ctx.config.getConfig('fees.commission_cap_bps', now)]);
  const line = (rate: SQL) => sql`(2 * ${l.annualRent} * ${rate} + 10000) / 20000`;
  const rate = cap === null ? sql`${l.agentCommissionBps}` : sql`LEAST(${l.agentCommissionBps}, ${sql.raw(String(cap))})`;
  const commission = sql<string>`(CASE WHEN ${l.agentCommissionPayer} = 'renter' THEN ${line(rate)} ELSE 0 END)`;
  const renterFee = sql<string>`(CASE WHEN ${l.agentId} IS NOT NULL THEN ${line(sql.raw(String(fee)))} ELSE 0 END)`;
  return { commission, renterFee, total: sql<string>`(${l.annualRent} + ${l.cautionDeposit} + ${commission} + ${renterFee})` };
};

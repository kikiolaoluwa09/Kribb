import { z } from 'zod';
import type { Kobo, Role, TermsLine, TermsView } from '../contracts/index.js';
import { negate, subtract, toWire, wireMoney } from '../platform/money/index.js';
import { defineView } from './serializer.js';

const party = z.enum(['renter', 'landlord', 'agent', 'kribb']);
const lineView = z.object({
  code: z.enum(['annual_rent', 'agent_commission', 'renter_service_fee', 'caution_deposit', 'landlord_fee', 'fee_vat']), label: z.string(), amount: wireMoney,
  basis: z.discriminatedUnion('kind', [z.object({ kind: z.literal('fixed') }), z.object({ kind: z.literal('bps'), bps: z.int(), of: z.literal('annual_rent') })]),
  payer: party, recipient: party, refundable: z.boolean().describe('After move-in. Until then everything can be refunded'),
}).meta({ id: 'TermsLine' });

/** The price of a deal as one person may see it. Shared by the deal page and the terms endpoints. */
export const moneyView = z.object({
  version: z.int(), status: z.enum(['pending_landlord', 'approved', 'agreed', 'superseded', 'declined']), proposed_by: z.enum(['system', 'landlord', 'renter']),
  lines: z.array(lineView).describe('My side only. They add up to my total'),
  total_to_pay: wireMoney.optional().describe('For the renter'), you_receive: wireMoney.optional().describe('For the landlord'), commission: wireMoney.optional().describe('For the agent'),
  below_private_minimum: wireMoney.nullable().optional().describe('Only for the landlord: how far the rent is below their own private minimum'),
}).meta({ id: 'DealMoney' });
export type MoneyView = z.infer<typeof moneyView>;

const shared = ['version', 'status', 'proposed_by', 'lines'] as const satisfies readonly (keyof MoneyView)[];
const moneyFor = defineView<MoneyView>()({
  renter: [...shared, 'total_to_pay'], agent: [...shared, 'commission'],
  landlord: [...shared, 'you_receive', 'below_private_minimum'], // R9
});

/** Lines this role pays or receives, signed so that they add up to its own total. */
const linesFor = (role: Role, lines: readonly TermsLine[]): MoneyView['lines'] => lines.filter((l) => l.payer === role || l.recipient === role).map((l) => ({
  ...l, amount: toWire(l.recipient === role && l.amount < 0 ? negate(l.amount) : l.amount),
}));

/** `privateMinimum` is null for everyone but the owning landlord. */
export const toMoney = (role: Role, t: TermsView, privateMinimum: Kobo | null): MoneyView => {
  const rent = t.lines.find((l) => l.code === 'annual_rent')!.amount;
  return moneyFor(role, {
    version: t.version, status: t.status as MoneyView['status'], proposed_by: t.proposedBy ?? 'system', lines: linesFor(role, t.lines),
    total_to_pay: toWire(t.renterTotal), you_receive: toWire(t.landlordNet), commission: toWire(t.agentNet),
    below_private_minimum: privateMinimum !== null && rent < privateMinimum ? toWire(subtract(privateMinimum, rent)) : null,
  });
};

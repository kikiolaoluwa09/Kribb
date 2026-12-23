import { and, eq, inArray, isNotNull, like, notExists, or, sql } from 'drizzle-orm';
import type { Kobo, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { newId } from '../../platform/ids.js';
import { ZERO, add, koboFromDb, subtract, sum } from '../../platform/money/index.js';

const { journals: j, ledgerEntries: e, transfers: t, payouts: p, refunds: r } = schema;

export type JournalKind =
  | 'collect' | 'partner_fee' | 'release' | 'payout_paid' | 'payout_returned' | 'kribb_transfer' | 'refund' | 'refund_paid' | 'unmatched_in' | 'unmatched_refund'
  | 'float_topup' | 'purchase' | 'recovery' | 'compensation';
/** One side of a journal. Exactly one of `debit` and `credit`. */
export interface Line { account: string; debit?: Kobo; credit?: Kobo; dealId?: Uuid | null; paymentId?: Uuid | null; memo?: string }
export interface Journal { key: string; kind: JournalKind; entries: Line[] }

export const ACCOUNTS = {
  partner: 'partner:balance', fees: 'expense:partner_fees', float: 'kribb:fee_float', own: 'kribb:own_account',
  held: (deal: Uuid) => `held:deal:${deal}`, payable: (role: 'landlord' | 'agent', user: Uuid) => `payable:${role}:${user}`,
  refundPayable: (deal: Uuid) => `refund_payable:deal:${deal}`, suspense: (payment: Uuid) => `suspense:payment:${payment}`,
  /** What recipients owe back after a refund that came too late (E12). */
  recoverable: (deal: Uuid) => `recoverable:deal:${deal}`,
} as const;
/** Customers' money: held for, or owed to, somebody other than Kribb. */
const OWED = ['held:%', 'payable:%', 'refund_payable:%', 'suspense:%'];
/** Payouts whose money has left the pooled balance and sits with, or is on its way from, the recipient's own account at the partner. */
const OUT_OF_POOL = ['queued', 'instructed', 'processing', 'failed', 'returned'];
const SOLVENCY_LOCK = 7_231_005;

/** Double entry. post() is the only code that writes it, and every balance is a sum: there is no balance column to drift. */
export const createLedger = (ctx: AppContext) => {
  /** Returns false when this key was posted before: nothing is written twice. The database checks the balance again at commit. */
  const post = async (tx: Tx, i: Journal): Promise<boolean> => {
    const lines = i.entries.filter((l) => (l.debit ?? l.credit) !== ZERO).map((l) => {
      if ((l.debit === undefined) === (l.credit === undefined)) throw new Error(`${i.kind}: a line is a debit or a credit`);
      const amount = l.debit ?? l.credit!;
      if (amount < 0) throw new Error(`${i.kind}: amounts are never negative`);
      if (l.account.startsWith('held:') && l.account !== ACCOUNTS.held(l.dealId ?? '')) throw new Error(`${i.kind}: held money must name its deal`);
      return { l, amount, direction: l.debit === undefined ? 'credit' : 'debit' };
    });
    const side = (d: string) => sum(lines.filter((x) => x.direction === d).map((x) => x.amount));
    if (lines.length < 2 || side('debit') !== side('credit')) throw new Error(`${i.kind}: the journal does not balance`);
    const [journal] = await q(tx).insert(j).values({ id: newId(), kind: i.kind, idempotencyKey: i.key, createdAt: ctx.clock.now() }).onConflictDoNothing().returning({ id: j.id });
    if (!journal) return false;
    await q(tx).insert(e).values(lines.map(({ l, amount, direction }) => ({
      id: newId(), journalId: journal.id, account: l.account, direction, amount, dealId: l.dealId ?? null, paymentId: l.paymentId ?? null, memo: l.memo ?? null, createdAt: ctx.clock.now(),
    })));
    return true;
  };

  const credits = sql<string>`coalesce(sum(CASE ${e.direction} WHEN 'credit' THEN ${e.amount} ELSE -${e.amount} END), 0)`;
  /** Credits minus debits: what Kribb owes on this account. Negative for something it owns. */
  const balance = async (account: string, tx?: Tx): Promise<Kobo> => koboFromDb((await ctx.db.on(tx).select({ n: credits }).from(e).where(eq(e.account, account)))[0]!.n);
  const balances = async (accounts: string[]): Promise<Map<string, Kobo>> =>
    new Map(accounts.length === 0 ? [] : (await ctx.db.primary.select({ account: e.account, n: credits }).from(e).where(inArray(e.account, accounts)).groupBy(e.account)).map((x) => [x.account, koboFromDb(x.n)]));
  const owed = async (tx?: Tx): Promise<Kobo> => koboFromDb((await ctx.db.on(tx).select({ n: credits }).from(e).where(or(...OWED.map((a) => like(e.account, a)))))[0]!.n);

  /** Still owed in the ledger, but already out of the partner's pooled balance: sent to a recipient there, or a refund on its way. */
  const outOfPool = async (tx?: Tx): Promise<Kobo> => {
    const db = ctx.db.on(tx);
    const total = sql<string>`coalesce(sum(amount), 0)`;
    const [sent] = await db.select({ n: total }).from(t).where(and(
      eq(t.status, 'created'), inArray(t.recipientRole, ['landlord', 'agent']), notExists(db.select({ one: sql`1` }).from(p).where(and(eq(p.transferId, t.id), or(eq(p.status, 'paid'), sql`NOT (${p.status} = ANY(${sql.param(OUT_OF_POOL)}))`)))),
    ));
    const [refunding] = await db.select({ n: total }).from(r).where(and(eq(r.status, 'processing'), isNotNull(r.partnerRef)));
    return add(koboFromDb(sent!.n), koboFromDb(refunding!.n));
  };
  /** What must be in the pooled balance right now for everyone else to be paid in full (G-15). */
  const mustHold = async (tx?: Tx): Promise<Kobo> => subtract(await owed(tx), await outOfPool(tx));
  /** Runs `work` only if sending `amount` out leaves enough for everyone owed. One caller at a time, so two transfers can't both use the same spare money. */
  const ifSolvent = async (tx: Tx, amount: Kobo, work: () => Promise<void>): Promise<boolean> => {
    await q(tx).execute(sql`SELECT pg_advisory_xact_lock(${SOLVENCY_LOCK})`);
    // Kribb's own transfers that were sent but not yet recorded may or may not be out of the balance. Count them as out.
    const [unsure] = await q(tx).select({ n: sql<string>`coalesce(sum(${t.amount}), 0)` }).from(t).where(and(eq(t.recipientRole, 'kribb'), eq(t.status, 'instructed')));
    const { available } = await ctx.adapters.payment.getBalance();
    if (available < add(await mustHold(tx), koboFromDb(unsure!.n), amount)) return false;
    await work();
    return true;
  };
  return { post, balance, balances, owed, outOfPool, mustHold, ifSolvent };
};
export type Ledger = ReturnType<typeof createLedger>;

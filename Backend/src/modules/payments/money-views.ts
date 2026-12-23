import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import type { DealStatus, DealView, Kobo, PaymentsPort, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { schema } from '../../platform/db/index.js';
import { fail, invalidField } from '../../platform/errors/index.js';
import { afterCursor, decodeCursor } from '../../platform/http/pagination.js';
import { newId } from '../../platform/ids.js';
import { ZERO, displayNaira, koboFromDb, sum } from '../../platform/money/index.js';
import { renderPdf } from '../../platform/pdf/index.js';
import { addDays, addMinutes, displayLagosDay, lagosDate, lagosDayAt } from '../../platform/time/index.js';
import { ACCOUNTS, type Ledger } from './ledger.js';
import { readLines, type Receipts } from './receipts.js';
import type { Payment, Payout, PayoutAccount, User } from './store.js';

const { payments: p, payouts: po, payoutAccounts, receipts: rc, refunds: r } = schema;

/** R5: where a deal's money is, as one word. Each of these is a different thing to the people waiting for it. */
export const MONEY_STATUSES = ['none', 'payment_processing', 'held', 'release_approved', 'payout_processing', 'paid', 'payout_failed', 'refund_processing', 'refunded', 'disputed', 'under_review'] as const;
export type MoneyStatus = (typeof MONEY_STATUSES)[number];
export const moneyStatus = (s: DealStatus): MoneyStatus => {
  switch (s) {
    case 'PAYMENT_PROCESSING': return 'payment_processing';
    case 'FUNDED': case 'CANCELLATION_REQUESTED': case 'AWAITING_MOVE_IN_CONFIRMATION': return 'held';
    case 'DISPUTED': return 'disputed';
    case 'RELEASE_APPROVED': return 'release_approved';
    case 'SETTLEMENT_PROCESSING': return 'payout_processing';
    case 'PAYOUT_FAILED': return 'payout_failed';
    case 'SETTLED': return 'paid';
    case 'REFUND_PENDING': return 'refund_processing';
    case 'REFUNDED': case 'PARTIALLY_REFUNDED': return 'refunded';
    case 'SETTLEMENT_EXCEPTION': return 'under_review';
    default: return 'none';
  }
};
const HELD_FOR: readonly DealStatus[] = ['FUNDED', 'CANCELLATION_REQUESTED', 'AWAITING_MOVE_IN_CONFIRMATION', 'DISPUTED'];
export interface Month { month: string; amount: Kobo }
export interface Waiting { dealId: Uuid; reference: string; moveInOn: string | null; status: MoneyStatus; amount: Kobo }
export const PERIODS = ['month', 'quarter', 'year'] as const;
const STATEMENT_DAYS = 366;
const LINK_MINUTES = 15;

/** What people see of their money. All of it is summed from the ledger or read from receipts; none of it is a stored total. */
export const createMoneyViews = (ctx: AppContext, s: { ledger: Ledger; receipts: Receipts }) => {
  const db = () => ctx.db.primary;
  // ── The ledger, for one person ──────────────────────────────
  /** Paid out by the bank, less anything sent back, by Lagos month. */
  const paidByMonth = async (account: string, from: Date): Promise<Month[]> => {
    const { rows } = await db().execute<{ month: string; amount: string }>(sql`
      SELECT to_char(j.created_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM') AS month, sum(CASE e.direction WHEN 'debit' THEN e.amount ELSE -e.amount END) AS amount
      FROM money.ledger_entries e JOIN money.journals j ON j.id = e.journal_id
      WHERE e.account = ${account} AND j.kind IN ('payout_paid', 'payout_returned') AND j.created_at >= ${from.toISOString()}::timestamptz GROUP BY 1`);
    return rows.map((x) => ({ month: x.month, amount: koboFromDb(x.amount) }));
  };
  /** The last 12 months, oldest first, with zeros where nothing happened. */
  const year = (rows: Month[]): Month[] => {
    const [y, m] = lagosDate(ctx.clock.now()).split('-').map(Number) as [number, number];
    return Array.from({ length: 12 }, (_, i) => {
      const at = y * 12 + (m - 1) - (11 - i);
      const month = `${Math.floor(at / 12)}-${String((at % 12) + 1).padStart(2, '0')}`;
      return { month, amount: rows.find((x) => x.month === month)?.amount ?? ZERO };
    });
  };
  /** Shares of paid deals that nobody has released yet. */
  const waiting = async (userId: Uuid, role: 'landlord' | 'agent'): Promise<Waiting[]> => {
    const deals = (await Promise.all((await ctx.ports.deals.openDealIds(userId)).map((id) => ctx.ports.deals.get(id))))
      .filter((d): d is DealView => d !== null && HELD_FOR.includes(d.status) && (role === 'landlord' ? d.landlordId : d.agentId) === userId);
    return Promise.all(deals.map(async (d) => {
      const terms = (await ctx.ports.terms.agreed(d.id))!;
      return { dealId: d.id, reference: d.reference, moveInOn: d.moveInOn, status: moneyStatus(d.status), amount: role === 'landlord' ? terms.landlordNet : terms.agentNet };
    }));
  };
  const recentPayouts = (userId: Uuid, role: string): Promise<Payout[]> => db().select().from(po).where(and(eq(po.recipientId, userId), eq(po.recipientRole, role))).orderBy(desc(po.id)).limit(20);
  const thisMonth = () => lagosDate(ctx.clock.now()).slice(0, 7);
  const yearAgo = () => lagosDayAt(`${year([])[0]!.month}-01`);

  const income = async (userId: Uuid) => {
    const account = ACCOUNTS.payable('landlord', userId);
    const [onItsWay, months, paid, held, payouts] = await Promise.all([
      s.ledger.balance(account), paidByMonth(account, yearAgo()),
      db().select({ lines: rc.lines }).from(rc).innerJoin(po, eq(po.id, rc.sourceId)).where(and(eq(rc.kind, 'payout'), eq(rc.ownerId, userId), eq(po.status, 'paid'), eq(po.recipientRole, 'landlord'))),
      waiting(userId, 'landlord'), recentPayouts(userId, 'landlord'),
    ]);
    const thisYear = thisMonth().slice(0, 4);
    return {
      onItsWay, receivedThisYear: sum(months.filter((m) => m.month.startsWith(thisYear)).map((m) => m.amount)), waiting: held, payouts,
      /** Caution deposits already paid to this landlord. They're owed back to tenants at the end of a tenancy. */
      depositsHeld: sum(paid.flatMap((x) => readLines(x.lines)).filter((l) => l.code === 'caution_deposit').map((l) => l.amount)),
      byMonth: year(months),
    };
  };
  const earnings = async (userId: Uuid, period: (typeof PERIODS)[number]) => {
    const account = ACCOUNTS.payable('agent', userId);
    const [onItsWay, months, held, payouts] = await Promise.all([s.ledger.balance(account), paidByMonth(account, yearAgo()), waiting(userId, 'agent'), recentPayouts(userId, 'agent')]);
    const chart = year(months);
    const now = Number(thisMonth().slice(5));
    const span = { month: 1, quarter: ((now - 1) % 3) + 1, year: now }[period]; // this calendar month, quarter or year so far
    return { period, released: sum(chart.slice(-span).map((m) => m.amount)), byMonth: chart, onItsWay, waiting: held, stillToCome: sum([onItsWay, ...held.map((h) => h.amount)]), payouts };
  };

  // ── Payments and payouts ────────────────────────────────────
  const myPayments = async (userId: Uuid, i: { limit: number; cursor: string | undefined }): Promise<Payment[]> => {
    const after = decodeCursor('newest', i.cursor);
    return db().select().from(p).where(and(eq(p.payerId, userId), ne(p.purpose, 'unmatched'), ne(p.status, 'reserved'), afterCursor(after, p.id, p.id, 'desc'))).orderBy(desc(p.id)).limit(i.limit + 1);
  };
  const refundsOf = async (paymentIds: Uuid[]) => (paymentIds.length === 0 ? [] : db().select({ id: r.id, paymentId: sql<Uuid>`coalesce(${p.originPaymentId}, ${p.id})`, amount: r.amount, status: r.status, reason: r.reason }).from(r).innerJoin(p, eq(p.id, r.paymentId))
    .where(and(sql`coalesce(${p.originPaymentId}, ${p.id}) IN ${paymentIds}`, ne(r.status, 'failed'))).orderBy(asc(r.id)));
  const payout = async (actor: User, id: Uuid): Promise<{ row: Payout; account: PayoutAccount | null }> => {
    const [found] = await db().select({ row: po, account: payoutAccounts }).from(po).leftJoin(payoutAccounts, eq(payoutAccounts.id, po.payoutAccountId)).where(eq(po.id, id));
    if (found?.row.recipientId !== actor.id || found.row.recipientRole !== actor.role) throw fail('NOT_FOUND');
    return found;
  };

  // ── Statements ──────────────────────────────────────────────
  const statement = async (actor: User, i: { from: string; to: string; format: 'pdf' | 'csv' }): Promise<{ url: string; expiresAt: Date }> => {
    if (i.to < i.from) throw invalidField('to', 'before_from');
    if (lagosDayAt(i.to) >= addDays(lagosDayAt(i.from), STATEMENT_DAYS)) throw invalidField('to', 'at_most_a_year');
    const rows = await db().select({ payout: po, lines: rc.lines }).from(po).innerJoin(rc, and(eq(rc.sourceId, po.id), eq(rc.kind, 'payout')))
      .where(and(eq(po.recipientId, actor.id), eq(po.recipientRole, actor.role), eq(po.status, 'paid'), sql`${po.paidAt} >= ${lagosDayAt(i.from).toISOString()}::timestamptz AND ${po.paidAt} < ${lagosDayAt(i.to, 1).toISOString()}::timestamptz`)).orderBy(asc(po.paidAt), asc(po.id));
    const paid = rows.map((x) => ({ reference: x.payout.reference!, day: lagosDate(x.payout.paidAt!), amount: x.payout.amount, lines: readLines(x.lines) }));
    const id = newId();
    const now = ctx.clock.now();
    const body = i.format === 'csv'
      ? Buffer.from(['date,payout,item,amount_ngn', ...paid.flatMap((x) => x.lines.map((l) => [x.day, x.reference, l.label, naira(l.amount)].map(cell).join(',')))].join('\r\n') + '\r\n')
      : await renderPdf('statement', {
        reference: `${i.from} to ${i.to}`, issuedAt: now, details: [{ label: 'Period', value: `${displayLagosDay(i.from)} ${i.from.slice(0, 4)} to ${displayLagosDay(i.to)} ${i.to.slice(0, 4)}` }],
        lines: paid.flatMap((x) => x.lines.map((l) => ({ label: `${x.day} ${x.reference} ${l.label}`, amount: l.amount }))), total: { label: 'Paid to you', amount: sum(paid.map((x) => x.amount)) },
      });
    const key = `statements/${actor.id}/${id}.${i.format}`;
    await ctx.storage.write({ bucket: 'private', key, body, contentType: i.format === 'csv' ? 'text/csv' : 'application/pdf' });
    await ctx.db.tx((tx) => ctx.audit(tx, { actor, action: 'statement.created', entity: { type: 'user', id: actor.id }, after: { from: i.from, to: i.to, format: i.format } }));
    return { url: await ctx.storage.presignGet({ bucket: 'private', key, ttlSeconds: LINK_MINUTES * 60 }), expiresAt: addMinutes(now, LINK_MINUTES) };
  };

  /** For the daily report (12). `held` is what is held at the end of each Lagos day. */
  const dailyTotals: PaymentsPort['dailyTotals'] = async (from, to) => {
    const { rows } = await ctx.db.replica.execute<{ day: string; held: string; released: string; refunded: string }>(sql`
      WITH e AS (
        SELECT (j.created_at AT TIME ZONE 'Africa/Lagos')::date AS day, j.kind, e.account, CASE e.direction WHEN 'credit' THEN e.amount ELSE -e.amount END AS n
        FROM money.ledger_entries e JOIN money.journals j ON j.id = e.journal_id)
      SELECT d::date::text AS day, (SELECT coalesce(sum(n), 0) FROM e WHERE account LIKE 'held:%' AND e.day <= d::date) AS held,
        (SELECT coalesce(-sum(n), 0) FROM e WHERE account LIKE 'held:%' AND kind = 'release' AND e.day = d::date) AS released,
        (SELECT coalesce(sum(n), 0) FROM e WHERE account = 'partner:balance' AND kind IN ('refund_paid', 'unmatched_refund') AND e.day = d::date) AS refunded
      FROM generate_series(${from}::date, ${to}::date, interval '1 day') d ORDER BY d`);
    return rows.map((x) => ({ day: x.day, held: koboFromDb(x.held), released: koboFromDb(x.released), refunded: koboFromDb(x.refunded) }));
  };
  return { income, earnings, myPayments, refundsOf, payout, statement, dailyTotals };
};
const naira = (a: Kobo): string => displayNaira(a).replace(/[₦,]/g, '').replace('−', '-');
/** Quoted, and never starting with a character a spreadsheet would run as a formula. A minus sign in front of a number is fine. */
const cell = (v: string): string => `"${(/^[=+@\t\r]|^-(?![\d.])/.test(v) ? `'${v}` : v).replaceAll('"', '""')}"`;
export type MoneyViews = ReturnType<typeof createMoneyViews>;

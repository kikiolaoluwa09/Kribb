import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { PartnerTransaction } from '../../contracts/adapters.js';
import type { Actor, Kobo, Tx, Uuid } from '../../contracts/index.js';
import type { AppContext } from '../../context.js';
import { q, schema } from '../../platform/db/index.js';
import { AppError, fail } from '../../platform/errors/index.js';
import { newId } from '../../platform/ids.js';
import { ZERO, kobo, sum } from '../../platform/money/index.js';
import { addDays, lagosDate, lagosDayAt } from '../../platform/time/index.js';
import { ACCOUNTS, type Journal, type Ledger, type Line } from './ledger.js';
import { system, wasRejected, type Store } from './store.js';

const { reconciliationRuns: runs, reconciliationItems: items, approvalRequests: approvals, payments: p, transfers: t, payouts: po, refunds: r, commissionRecoveries: rec, systemWindows } = schema;
export type Item = typeof items.$inferSelect;
export type Run = typeof runs.$inferSelect;
export type Staff = Extract<Actor, { type: 'staff' }>;
type Kind = Exclude<PartnerTransaction['kind'], 'fee'>;
interface Booked { kind: Kind; ref: string; amount: Kobo; dealId: Uuid | null }
type ItemKind = 'amount_differs' | 'unknown_at_kribb' | 'missing_at_partner' | 'balance_short';
const JOB = system('reconcile.partner');

/** What finance may post to put a difference right. It never touches a held, payable or refund account: those people are owed what they are owed. */
export const correction = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('float_topup'), amount: z.int().positive() }),
  z.strictObject({ kind: z.literal('partner_fee'), amount: z.int().positive() }),
  z.strictObject({ kind: z.literal('partner_difference'), amount: z.int().positive(), direction: z.enum(['partner_has_more', 'partner_has_less']) }),
]);
export type Correction = z.output<typeof correction>;
const proposal = z.object({ item_id: z.uuid(), deal_id: z.uuid().nullable(), evidence: z.string(), correction });

/** Compares the partner's list with our books. It finds differences and stops the deal; only two people can settle one (T28, T31). */
export const createReconciliation = (ctx: AppContext, s: { store: Store; ledger: Ledger }) => {
  const { store, ledger } = s;
  const { payment: partner } = ctx.adapters;

  // ── Pausing ─────────────────────────────────────────────────
  /** Stops the money queue until a person ends the window. */
  const pausePayments = async (why: string): Promise<void> => {
    store.alert(why);
    await ctx.db.tx(async (tx) => {
      const [open] = await q(tx).select({ id: systemWindows.id }).from(systemWindows).where(and(eq(systemWindows.status, 'payments_paused'), isNull(systemWindows.endedAt)));
      if (open) return;
      const id = newId();
      await q(tx).insert(systemWindows).values({ id, status: 'payments_paused', startsAt: ctx.clock.now(), reason: why });
      await ctx.audit(tx, { actor: JOB, action: 'system_window.opened', entity: { type: 'system_window', id }, after: { status: 'payments_paused' }, reason: why });
      await ctx.emit(tx, { type: 'system.window_opened', aggregate: 'system', aggregateId: id, payload: { window_id: id, status: 'payments_paused', planned_until: null } });
    });
  };
  /** If the partner pays people out by itself, held money could leave without us. Checked when the worker starts, and daily. */
  const checkAutomaticPayouts = async (): Promise<void> => { if (!(await partner.automaticPayoutsOff())) await pausePayments('automatic_payouts_on'); };

  // ── Our side ────────────────────────────────────────────────
  const booked = async (refs: string[]): Promise<Map<string, Booked>> => {
    const out = new Map<string, Booked>();
    if (refs.length === 0) return out;
    const db = ctx.db.primary;
    const put = (kind: Kind, rows: { ref: string | null; amount: Kobo | null; dealId: Uuid | null }[]) => { for (const x of rows) out.set(`${kind}:${x.ref}`, { kind, ref: x.ref!, amount: x.amount!, dealId: x.dealId }); };
    // Money that didn't fit is its own row, for what actually arrived, so it wins over the payment it came in on.
    const paid = await db.select({ ref: p.partnerRef, amount: p.amount, dealId: p.dealId }).from(p).where(and(inArray(p.partnerRef, refs), eq(p.status, 'confirmed')));
    const misfits = await db.select({ ref: sql<string>`substr(${p.idempotencyKey}, 11)`, amount: p.amount, dealId: p.dealId }).from(p).where(and(eq(p.purpose, 'unmatched'), inArray(p.idempotencyKey, refs.map((x) => `unmatched:${x}`))));
    put('collection', [...paid, ...misfits]);
    put('refund', await db.select({ ref: r.partnerRef, amount: r.amount, dealId: r.dealId }).from(r).where(inArray(r.partnerRef, refs)));
    const deal = sql<Uuid>`(SELECT deal_id FROM money.releases WHERE id = ${t.releaseId})`;
    put('transfer', await db.select({ ref: t.partnerRef, amount: t.amount, dealId: deal }).from(t).where(inArray(t.partnerRef, refs)));
    put('transfer', await db.select({ ref: po.takeBackRef, amount: po.amount, dealId: po.dealId }).from(po).where(inArray(po.takeBackRef, refs)));
    put('transfer', await db.select({ ref: po.resendRef, amount: po.amount, dealId: po.dealId }).from(po).where(inArray(po.resendRef, refs)));
    put('transfer', await db.select({ ref: rec.partnerRef, amount: rec.amount, dealId: rec.dealId }).from(rec).where(inArray(rec.partnerRef, refs)));
    put('payout', await db.select({ ref: po.partnerRef, amount: po.amount, dealId: po.dealId }).from(po).where(inArray(po.partnerRef, refs)));
    return out;
  };
  /** What we recorded on this day, with a way to ask the partner about each one. */
  const ourDay = async (day: string): Promise<(Booked & { exists: () => Promise<boolean> })[]> => {
    const db = ctx.db.primary;
    const [from, to] = [lagosDayAt(day), lagosDayAt(day, 1)];
    const known = (ask: () => Promise<unknown>) => async () => { try { return Boolean(await ask()); } catch (e) { if (wasRejected(e)) return false; throw e; } };
    const paid = await db.select().from(p).where(and(eq(p.status, 'confirmed'), gte(p.confirmedAt, from), lt(p.confirmedAt, to)));
    const sent = await db.select({ t, dealId: sql<Uuid>`(SELECT deal_id FROM money.releases WHERE id = ${t.releaseId})` }).from(t).where(and(isNotNull(t.partnerRef), gte(t.createdAt, from), lt(t.createdAt, to)));
    const paidOut = await db.select().from(po).where(and(isNotNull(po.partnerRef), gte(po.createdAt, from), lt(po.createdAt, to)));
    const back = await db.select().from(r).where(and(isNotNull(r.partnerRef), gte(r.createdAt, from), lt(r.createdAt, to)));
    return [
      ...await Promise.all(paid.map(async (x) => { const ref = await store.partnerRefOf(x); return { kind: 'collection' as const, ref, amount: x.amount, dealId: x.dealId, exists: known(async () => (await partner.getCollection(ref)).status === 'confirmed') }; })),
      ...sent.map((x) => ({ kind: 'transfer' as const, ref: x.t.partnerRef!, amount: x.t.amount, dealId: x.dealId, exists: known(() => partner.findTransfer(x.t.idempotencyKey)) })),
      ...paidOut.map((x) => ({ kind: 'payout' as const, ref: x.partnerRef!, amount: x.amount, dealId: x.dealId, exists: known(() => partner.getPayout(x.partnerRef!)) })),
      ...back.map((x) => ({ kind: 'refund' as const, ref: x.partnerRef!, amount: x.amount, dealId: x.dealId, exists: known(() => partner.getRefund(x.partnerRef!)) })),
    ];
  };

  // ── The daily run ───────────────────────────────────────────
  const openItem = async (runId: Uuid, i: { kind: ItemKind; ref: string; dealId: Uuid | null; expected: Kobo | null; actual: Kobo | null }): Promise<void> => {
    await ctx.db.tx(async (tx) => {
      if (i.dealId) await store.lockDeal(tx, i.dealId);
      const [row] = await q(tx).insert(items).values({ id: newId(), runId, ...i, status: 'open', createdAt: ctx.clock.now() }).onConflictDoNothing().returning();
      if (!row) return; // finance already has it
      await ctx.audit(tx, { actor: JOB, action: 'reconciliation.item_opened', entity: { type: 'reconciliation_item', id: row.id }, after: { kind: i.kind, expected: i.expected, actual: i.actual }, evidence: { deal_id: i.dealId, partner_ref: i.ref } });
      if (i.dealId) await stopDeal(tx, i.dealId);
      store.alert('reconciliation_mismatch', { dealId: i.dealId });
    });
  };
  /** T28. A deal that already ended has nothing left to stop. In a savepoint: a home that was relet can refuse the change (G-46), and the item must stay. */
  const stopDeal = async (tx: Tx, dealId: Uuid): Promise<void> => {
    try { await q(tx).transaction(async (inner) => { await ctx.transitionDeal(inner as unknown as Tx, { dealId, event: 'ledger_mismatch', actor: JOB }); }); } catch (e) {
      if (!(e instanceof AppError)) throw e;
      if (e.code !== 'STATE_CHANGED') store.alert('deal_not_stopped', { dealId });
    }
  };
  /** J2. The partner's charges are Kribb's cost, never the renter's or the landlord's. */
  const bookFees = async (list: PartnerTransaction[]): Promise<Kobo> => {
    const fees = list.filter((x) => x.kind === 'fee');
    for (const f of fees) await ctx.db.tx((tx) => ledger.post(tx, { key: `fee:${f.ref}`, kind: 'partner_fee', entries: [{ account: ACCOUNTS.fees, debit: kobo(f.amount), memo: f.ref }, { account: ACCOUNTS.partner, credit: kobo(f.amount), memo: f.ref }] }));
    return sum(fees.map((f) => kobo(f.amount)));
  };
  const compare = async (day: string, runId: Uuid): Promise<{ list: PartnerTransaction[]; fees: Kobo }> => {
    const list = await partner.listTransactions(day);
    const ours = await booked([...new Set(list.filter((x) => x.kind !== 'fee').map((x) => x.ref))]);
    for (const x of list) {
      if (x.kind === 'fee') continue;
      const mine = ours.get(`${x.kind}:${x.ref}`);
      if (!mine) await openItem(runId, { kind: 'unknown_at_kribb', ref: x.ref, dealId: null, expected: null, actual: kobo(x.amount) });
      else if (mine.amount !== x.amount) await openItem(runId, { kind: 'amount_differs', ref: x.ref, dealId: mine.dealId, expected: mine.amount, actual: kobo(x.amount) });
    }
    const listed = new Set(list.map((x) => `${x.kind}:${x.ref}`));
    // Something recorded near midnight may be on the partner's next day, so ask about it before calling it missing.
    for (const x of await ourDay(day)) if (!listed.has(`${x.kind}:${x.ref}`) && !(await x.exists())) await openItem(runId, { kind: 'missing_at_partner', ref: x.ref, dealId: x.dealId, expected: x.amount, actual: null });
    return { list, fees: await bookFees(list) };
  };
  const checkBalance = async (day: string, runId: Uuid): Promise<{ available: Kobo; needed: Kobo }> => {
    const available = kobo((await partner.getBalance()).available);
    const needed = await ledger.mustHold();
    if (available < ZERO) await pausePayments('partner_balance_negative');
    if (available < needed) await openItem(runId, { kind: 'balance_short', ref: `balance:${day}`, dealId: null, expected: needed, actual: available });
    return { available, needed };
  };
  /** reconcile.partner, for yesterday. One finished run per day; one that died starts again and adds nothing twice. */
  const run = async (day = lagosDate(addDays(ctx.clock.now(), -1))): Promise<void> => {
    await checkAutomaticPayouts();
    await ctx.db.primary.insert(runs).values({ id: newId(), forDate: day, status: 'running', totals: {} }).onConflictDoNothing();
    const [row] = await ctx.db.primary.select().from(runs).where(eq(runs.forDate, day));
    if (row!.finishedAt) return;
    const { list, fees } = await compare(day, row!.id);
    const { available, needed } = await checkBalance(day, row!.id);
    const total = (kind: PartnerTransaction['kind']) => sum(list.filter((x) => x.kind === kind).map((x) => kobo(x.amount)));
    const [{ n } = { n: 0 }] = await ctx.db.primary.select({ n: sql<number>`count(*)::int` }).from(items).where(eq(items.runId, row!.id));
    await ctx.db.primary.update(runs).set({
      status: n > 0 ? 'mismatched' : 'matched', finishedAt: ctx.clock.now(),
      totals: { collections: total('collection'), transfers: total('transfer'), payouts: total('payout'), refunds: total('refund'), fees, balance: available, must_hold: needed },
    }).where(eq(runs.id, row!.id));
    ctx.telemetry.reconciledAt.set(ctx.clock.now().getTime() / 1000);
    await countOpen();
  };
  const countOpen = async (): Promise<void> => {
    const [{ n } = { n: 0 }] = await ctx.db.primary.select({ n: sql<number>`count(*)::int` }).from(items).where(ne(items.status, 'resolved'));
    ctx.telemetry.reconciliationOpen.set(n);
  };

  // ── Two people settle it ────────────────────────────────────
  const lockItem = async (tx: Tx, id: Uuid): Promise<Item> => {
    const [seen] = await q(tx).select().from(items).where(eq(items.id, id));
    if (!seen) throw fail('NOT_FOUND');
    if (seen.dealId) await store.lockDeal(tx, seen.dealId);
    return (await q(tx).select().from(items).where(eq(items.id, id)).for('update'))[0]!;
  };
  const auditItem = (tx: Tx, actor: Staff, action: string, row: Item, reason: string, evidence: Record<string, unknown> = {}) =>
    ctx.audit(tx, { actor, action: `reconciliation.${action}`, entity: { type: 'reconciliation_item', id: row.id }, before: { status: row.status }, reason, evidence: { deal_id: row.dealId, partner_ref: row.ref, ...evidence } });
  const propose = async (tx: Tx, actor: Staff, id: Uuid, i: { reason: string; evidence: string; correction: Correction }): Promise<Item> => {
    await ctx.authorize(actor, 'reconciliation.resolve', { context: { accountStatus: 'active' }, entity: { type: 'reconciliation_item', id }, tx });
    const row = await lockItem(tx, id);
    if (row.status !== 'open') throw fail('STATE_CHANGED', { status: row.status });
    const approvalId = newId();
    await q(tx).insert(approvals).values({ id: approvalId, kind: 'exception_resolution', payload: { item_id: id, deal_id: row.dealId, evidence: i.evidence, correction: i.correction }, reason: i.reason, makerId: actor.id, status: 'pending', createdAt: ctx.clock.now() });
    await auditItem(tx, actor, 'resolution_proposed', row, i.reason, { evidence: i.evidence, correction: i.correction, approval_id: approvalId });
    return (await q(tx).update(items).set({ status: 'awaiting_approval', approvalId, resolution: i.reason }).where(eq(items.id, id)).returning())[0]!;
  };
  const journalFor = (row: Item, c: Correction): Journal | null => {
    if (c.kind === 'none') return null;
    const amount = kobo(c.amount);
    const memo = `corrects ${row.ref}`;
    const pair = (debit: string, credit: string): Line[] => [{ account: debit, debit: amount, memo }, { account: credit, credit: amount, memo }];
    const entries = c.kind === 'float_topup' ? pair(ACCOUNTS.partner, ACCOUNTS.float) : c.kind === 'partner_fee' ? pair(ACCOUNTS.fees, ACCOUNTS.partner)
      : c.direction === 'partner_has_more' ? pair(ACCOUNTS.partner, 'unexplained:partner') : pair('unexplained:partner', ACCOUNTS.partner);
    return { key: `compensation:${row.id}`, kind: c.kind === 'float_topup' ? 'float_topup' : 'compensation', entries };
  };
  /** The second person. The database also refuses the same person twice. */
  const decide = async (tx: Tx, actor: Staff, id: Uuid, i: { approve: boolean; reason: string }): Promise<Item> => {
    await ctx.authorize(actor, 'reconciliation.resolve', { context: { accountStatus: 'active' }, entity: { type: 'reconciliation_item', id }, tx });
    const row = await lockItem(tx, id);
    if (row.status !== 'awaiting_approval' || !row.approvalId) throw fail('STATE_CHANGED', { status: row.status });
    const [request] = await q(tx).select().from(approvals).where(eq(approvals.id, row.approvalId)).for('update');
    if (request!.makerId === actor.id) throw fail('ROLE_NOT_ALLOWED', { approval: 'needs_another_person' });
    const now = ctx.clock.now();
    await q(tx).update(approvals).set({ status: i.approve ? 'approved' : 'rejected', checkerId: actor.id, decidedAt: now }).where(eq(approvals.id, request!.id));
    await auditItem(tx, actor, i.approve ? 'resolution_approved' : 'resolution_rejected', row, i.reason, { approval_id: request!.id });
    if (!i.approve) return (await q(tx).update(items).set({ status: 'open', approvalId: null, resolution: null }).where(eq(items.id, id)).returning())[0]!;
    const journal = journalFor(row, proposal.parse(request!.payload).correction);
    if (journal) await ledger.post(tx, journal);
    const [done] = await q(tx).update(items).set({ status: 'resolved', resolvedBy: actor.id, resolvedAt: now }).where(eq(items.id, id)).returning();
    if (row.dealId) await resumeDeal(tx, actor, row.dealId, request!.id);
    return done!;
  };
  /** T31, once nothing about this deal is still open. */
  const resumeDeal = async (tx: Tx, actor: Staff, dealId: Uuid, approvalId: Uuid): Promise<void> => {
    const [left] = await q(tx).select({ id: items.id }).from(items).where(and(eq(items.dealId, dealId), ne(items.status, 'resolved'))).limit(1);
    if (left || (await store.deal(dealId, tx)).status !== 'SETTLEMENT_EXCEPTION') return;
    await ctx.transitionDeal(tx, { dealId, event: 'exception_resolved', actor, context: { approvalId } });
    await store.next(tx, 'resume', dealId, dealId);
  };
  const overview = async (i: { status: string | undefined }): Promise<{ runs: Run[]; items: Item[]; balance: { owed: Kobo; needed: Kobo } }> => {
    const [lastRuns, rows, owed, needed] = await Promise.all([
      ctx.db.primary.select().from(runs).orderBy(desc(runs.forDate)).limit(30),
      ctx.db.primary.select().from(items).where(i.status ? eq(items.status, i.status) : ne(items.status, 'resolved')).orderBy(desc(items.id)).limit(200),
      ledger.owed(), ledger.mustHold(),
    ]);
    return { runs: lastRuns, items: rows, balance: { owed, needed } };
  };
  return { run, checkAutomaticPayouts, pausePayments, propose, decide, overview, countOpen };
};
export type Reconciliation = ReturnType<typeof createReconciliation>;

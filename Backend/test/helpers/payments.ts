import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, expect, vi } from 'vitest';
import type { CaseDecisionView, Kobo, Role, StaffRole, Uuid } from '../../src/contracts/index.js';
import { ProviderError } from '../../src/adapters/guard.js';
import { paymentServices, paymentsModule } from '../../src/modules/payments/index.js';
import { termsModule } from '../../src/modules/terms/index.js';
import { schema } from '../../src/platform/db/index.js';
import { newId } from '../../src/platform/ids.js';
import { ZERO, kobo } from '../../src/platform/money/index.js';
import type { HarnessOptions } from './harness.js';
import { useTerms } from './terms.js';

export const NAME = { firstName: 'Chidi', lastName: 'Okafor' };
type User = { id: Uuid; token: string };
export interface PaidRoom { dealId: Uuid; id: Uuid; renter: User; owner: User; agent?: User }
const START = '2026-12-14T09:00:00Z'; // the Monday every deal here begins on
export const MOVE_IN = '2027-01-15T08:00:00Z';

/** Deals with real money steps. Workers are off: drain() runs the queued steps one by one, so a test decides what happens between them. */
export const usePayments = (o: HarnessOptions = {}) => {
  const t = useTerms({ more: [termsModule, paymentsModule], workers: false, ...o } as HarnessOptions);
  const { h, p, ok, db } = t;
  const s = () => paymentServices(h.ctx);
  let done = new Set<string>();
  // The partner's circuit breaker waits 30 real seconds after an outage. Tests move that clock on instead.
  const real = performance.now.bind(performance);
  let skew = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => real() + skew);
  beforeEach(async () => {
    done = new Set((await db().select({ id: schema.domainEvents.id }).from(schema.domainEvents)).map((e) => String(e.id))); // other tests' leftovers
    h.clock.set(START);
    h.world.caseBlocks = false; h.world.cases.clear(); h.world.caseFails = false;
    m.partnerIsBack();
  });
  const run = async (type: string, payload: Record<string, string>): Promise<void> => {
    if (type === 'partner.event_received') return s().partnerEvents.process(payload.event_row_id!);
    if (type === 'money.step_due') return s().jobs.STEPS[payload.step as 'payout'](payload.id!);
  };
  const m = {
    ...t, s,
    partnerIsBack(): void { h.partner.timeoutAfterSuccess.clear(); h.partner.unavailable.clear(); skew += 31_000; },
    /** A verified place to be paid, already past its 48 hours. */
    async account(user: Uuid, status = 'active'): Promise<Uuid> {
      const r = await h.partner.createRecipient({ userId: user, bankCode: '058', accountNumber: String(Math.floor(1e9 + Number(`0x${newId().slice(-8)}`) % 9e9)) });
      const id = newId();
      await db().insert(schema.payoutAccounts).values({ id, userId: user, bankCode: '058', accountLast4: r.last4, accountToken: r.accountId, accountName: r.accountName, nameMatch: true, status, createdAt: h.clock.now(), activeFrom: h.clock.now() });
      return id;
    },
    tokenOf: async (accountId: Uuid) => (await db().select().from(schema.payoutAccounts).where(eq(schema.payoutAccounts.id, accountId)))[0]!.accountToken,
    /** Agreed terms, a confirmed visit and somewhere to pay everyone. */
    async payable(pending: Promise<Omit<PaidRoom, 'agent'> & { agent?: User }> | (Omit<PaidRoom, 'agent'> & { agent?: User })): Promise<PaidRoom> {
      const r = await pending;
      const host = r.agent ?? r.owner;
      await t.hours(host.id);
      const visit = await t.visit(r);
      await ok(t.act(visit, 'confirm', host.token));
      for (const u of [r.owner, r.agent]) if (u) await m.account(u.id);
      await t.agreed(r);
      return r;
    },
    withAgentPayable: () => { h.clock.set(START); return m.payable(t.pendingWithAgent()); },
    directPayable: () => { h.clock.set(START); return m.payable(t.pending()); },
    pay: (r: PaidRoom, more: { key?: string; body?: object; token?: string } = {}) => p.post(`/v1/deals/${r.dealId}/payments`, { method: 'bank_transfer', terms_version: 1, ...more.body }, more.token ?? r.renter.token, more.key ? { key: more.key } : {}),
    payment: async (dealId: Uuid) => (await db().select().from(schema.payments).where(and(eq(schema.payments.dealId, dealId), eq(schema.payments.purpose, 'deal'))).orderBy(sql`id DESC`).limit(1))[0]!,
    async started(r: PaidRoom) { await ok(m.pay(r)); return (await m.payment(r.dealId)).partnerRef!; },
    /** Posts everything the partner has signed, then runs the queue. */
    async deliver(times = 1): Promise<void> {
      const sent = h.partner.takeDeliveries();
      for (let i = 0; i < times; i++) for (const w of sent) expect((await p.webhook('/webhooks/payments', w)).statusCode).toBe(200);
      await m.drain();
    },
    /** Runs what is queued, oldest first, until nothing is left. A step that fails is tried again, like the real queue. */
    async drain(o: { tries?: number } = {}): Promise<void> {
      for (;;) {
        const rows = (await db().select().from(schema.domainEvents).orderBy(schema.domainEvents.id)).filter((e) => !done.has(String(e.id)));
        if (rows.length === 0) return;
        for (const e of rows) {
          for (let left = o.tries ?? 5; ; left--) {
            try { await run(e.type, e.payload as Record<string, string>); break; } catch (err) { if (left <= 1) throw err; }
          }
          done.add(String(e.id));
        }
      }
    },
    /** Forgets queued work, as if it had run out of tries. */
    async skip(): Promise<void> { for (const e of await db().select({ id: schema.domainEvents.id }).from(schema.domainEvents)) done.add(String(e.id)); },
    async funded(r: Promise<PaidRoom> | PaidRoom): Promise<PaidRoom> { const x = await r; h.partner.confirmPayment(await m.started(x)); await m.deliver(); expect((await t.deal(x.dealId)).status).toBe('FUNDED'); return x; },
    async due(r: Promise<PaidRoom> | PaidRoom): Promise<PaidRoom> { const x = await m.funded(r); h.clock.set(MOVE_IN); await s().due.startDue(); return x; },
    confirm: (r: PaidRoom, who: 'renter' | 'owner') => p.post(`/v1/deals/${r.dealId}/move-in/confirm`, {}, r[who].token),
    async released(r: Promise<PaidRoom> | PaidRoom): Promise<PaidRoom> { const x = await m.due(r); await ok(m.confirm(x, 'renter')); await ok(m.confirm(x, 'owner')); return x; },
    /** The bank says yes to every payout that is waiting. */
    async bankPays(): Promise<void> { for (const ref of h.partner.payoutRefs()) h.partner.finishPayout(ref, 'paid'); await m.deliver(); },
    async bankRefunds(): Promise<void> { for (const ref of h.partner.refundRefs()) h.partner.finishRefund(ref, 'succeeded'); await m.deliver(); },
    async settledDeal(r: Promise<PaidRoom> | PaidRoom): Promise<PaidRoom> { const x = await m.released(r); await m.drain(); await m.bankPays(); expect((await t.deal(x.dealId)).status).toBe('SETTLED'); return x; },
    held: (dealId: Uuid) => s().ledger.balance(`held:deal:${dealId}`),
    /** Every line this deal caused, as "account debit amount". */
    async journal(kind: string, dealId: Uuid): Promise<string[]> {
      const { rows } = await db().execute<{ line: string }>(sql`SELECT e.account || ' ' || e.direction || ' ' || e.amount AS line FROM money.ledger_entries e JOIN money.journals j ON j.id = e.journal_id WHERE j.kind = ${kind} AND e.deal_id = ${dealId} ORDER BY e.id`);
      return rows.map((r) => r.line);
    },
    transfers: async (dealId: Uuid) => (await db().select({ t: schema.transfers }).from(schema.transfers).innerJoin(schema.releases, eq(schema.releases.id, schema.transfers.releaseId)).where(eq(schema.releases.dealId, dealId)).orderBy(schema.transfers.id)).map((x) => x.t),
    payouts: (dealId: Uuid) => db().select().from(schema.payouts).where(eq(schema.payouts.dealId, dealId)).orderBy(schema.payouts.id),
    refunds: (dealId: Uuid) => db().select().from(schema.refunds).where(eq(schema.refunds.dealId, dealId)).orderBy(schema.refunds.id),
    unmatched: (dealId: Uuid) => db().select().from(schema.payments).where(and(eq(schema.payments.dealId, dealId), eq(schema.payments.purpose, 'unmatched'))),
    /** How often each kind of call that moves money really happened. */
    moves: (from = 0): string[] => h.partner.moves.slice(from).map((x) => x.method),
    async decision(dealId: Uuid, outcome: 'release' | 'refund', set: Partial<CaseDecisionView> = {}): Promise<CaseDecisionView> {
      const [reviewer, lead] = [await h.make.staff(['case_reviewer']), await h.make.staff(['case_lead'])];
      const caseId = set.caseId ?? h.world.cases.get(dealId)?.id ?? await h.ctx.db.tx((tx) => h.ctx.ports.cases.open({ kind: 'other', dealId, raisedBy: { type: 'system', job: 'test' } }, tx));
      h.world.cases.delete(dealId); // decided, so it no longer blocks (G-02)
      const d: CaseDecisionView = { id: newId(), caseId, dealId, outcome, refundAmount: null, approvalStatus: 'approved', decidedBy: reviewer, approvedBy: lead, ...set };
      h.world.decisions.set(d.id, d);
      return d;
    },
    refundByCase: async (dealId: Uuid, amount: Kobo, set: Partial<CaseDecisionView> = {}) => {
      const d = await m.decision(dealId, 'refund', set);
      return h.ctx.db.tx((tx) => h.ctx.ports.settlement.requestRefund({ dealId, amount, source: { kind: 'case', caseId: d.caseId, decisionId: d.id }, actor: { type: 'staff', id: d.decidedBy, roles: ['case_reviewer'], sessionId: d.id }, reason: 'decided' }, tx));
    },
    raiseCase: (r: PaidRoom, by: Role = 'landlord') => h.ctx.db.tx(async (tx) => {
      const id = await h.ctx.ports.cases.open({ kind: 'other', dealId: r.dealId, raisedBy: { type: 'system', job: 'test' } }, tx);
      const who = by === 'landlord' ? r.owner.id : r.renter.id;
      await h.ctx.transitionDeal(tx, { dealId: r.dealId, event: 'case_raised', actor: { type: 'user', id: who, role: by, sessionId: newId() } });
      return id;
    }),
    finance: async () => { const roles: StaffRole[] = ['finance_ops']; const id = await h.make.staff(roles); return { id, token: h.sessions.staff(id, roles) }; },
    status: async (dealId: Uuid) => (await t.deal(dealId)).status,
    listing: async (id: Uuid) => (await db().select().from(schema.listings).where(eq(schema.listings.id, id)))[0]!.status,
    /** The money Kribb puts in so partner fees never come out of anyone's deal (G-15). */
    async float(amount = 100_000_000): Promise<void> {
      h.partner.topUp(kobo(amount));
      await h.ctx.db.tx((tx) => s().ledger.post(tx, { key: `test-float:${newId()}`, kind: 'float_topup', entries: [{ account: 'partner:balance', debit: kobo(amount) }, { account: 'kribb:fee_float', credit: kobo(amount) }] }));
    },
    /** Balanced, nothing negative, and the partner really has what everyone is owed. */
    async sound(): Promise<void> {
      const { rows } = await db().execute<{ off: string }>(sql`SELECT coalesce(sum(CASE direction WHEN 'debit' THEN amount ELSE -amount END), 0) AS off FROM money.ledger_entries`);
      expect(Number(rows[0]!.off)).toBe(ZERO);
      expect((await h.partner.getBalance()).available).toBeGreaterThanOrEqual(await s().ledger.mustHold());
    },
    lost: new ProviderError('payment', 'timeout', true),
  };
  return m;
};
export type Payments = ReturnType<typeof usePayments>;

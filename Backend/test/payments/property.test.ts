import * as fc from 'fast-check';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { add, kobo, subtract, sum } from '../../src/platform/money/index.js';
import { HOURS } from '../clock.js';
import { usePayments, type PaidRoom } from '../helpers/payments.js';

const m = usePayments();
const { h, p } = m;
const TOTAL = 250_000_000;
interface Row { ref: string; status: string; amount: number }
const atPartner = (what: 'payouts' | 'refunds' | 'collections') => [...(Reflect.get(h.partner, what) as Map<string, Row & { amountReceived: number | null; reference: string }>).values()];

const ACTIONS = ['pay', 'paid', 'paid', 'wrongAmount', 'twice', 'returned', 'days', 'moveInDay', 'renter', 'owner', 'renter', 'owner', 'case', 'decideRelease', 'decideRefund', 'cancel', 'cancelByOwner', 'agree', 'banksPay', 'banksRefuse', 'refundFails', 'resume', 'lostAnswer', 'duplicate'] as const;
type Action = (typeof ACTIONS)[number];

/** Each action may be refused. What must hold is about the money, whatever happened. */
const act = async (r: PaidRoom, a: Action): Promise<void> => {
  const ref = (await m.payment(r.dealId))?.partnerRef;
  const unpaid = () => ref && atPartner('collections').find((c) => c.ref === ref)!.status !== 'confirmed';
  switch (a) {
    case 'pay': await m.pay(r); break;
    case 'paid': if (unpaid()) h.partner.confirmPayment(ref!); break;
    case 'wrongAmount': if (unpaid()) h.partner.confirmPayment(ref!, { amount: kobo(249_999_999) }); break;
    case 'twice': if (ref) h.partner.payAgain(ref); break;
    case 'returned': if (unpaid()) h.partner.returnPayment(ref!); break;
    case 'days': h.clock.advance(20 * HOURS); await m.s().collections.expireDue(); await m.s().cancellations.escalateOverdue(); await m.s().due.remind(); break;
    case 'moveInDay': if (h.clock.now() < new Date('2027-01-15T08:00:00Z')) h.clock.set('2027-01-15T08:00:00Z'); await m.s().collections.expireDue(); await m.s().due.startDue(); break;
    case 'renter': case 'owner': await m.confirm(r, a); break;
    case 'case': if (!h.world.cases.has(r.dealId)) await m.raiseCase(r).catch(() => undefined); break;
    case 'decideRelease': if (h.world.cases.has(r.dealId)) { const d = await m.decision(r.dealId, 'release'); await h.ctx.db.tx((tx) => h.ctx.ports.settlement.evaluateRelease(r.dealId, { kind: 'case_decision', caseId: d.caseId, decisionId: d.id }, tx)).catch(() => undefined); } break;
    case 'decideRefund': if (h.world.cases.has(r.dealId)) await m.refundByCase(r.dealId, kobo(TOTAL)).catch(() => undefined); break;
    case 'cancel': case 'cancelByOwner': await p.post(`/v1/deals/${r.dealId}/cancellation`, { reason: 'x' }, a === 'cancel' ? r.renter.token : r.owner.token); break;
    case 'agree': for (const c of await m.db().select().from(schema.dealCancellations).where(eq(schema.dealCancellations.dealId, r.dealId))) await p.post(`/v1/deals/${r.dealId}/cancellation/${c.id}/agree`, {}, r.owner.token); break;
    case 'banksPay': for (const x of h.partner.payoutRefs()) h.partner.finishPayout(x, 'paid'); for (const x of h.partner.refundRefs()) h.partner.finishRefund(x, 'succeeded'); break;
    case 'banksRefuse': for (const x of h.partner.payoutRefs()) h.partner.finishPayout(x, 'failed', 'bank_unavailable'); break;
    case 'refundFails': for (const x of h.partner.refundRefs()) h.partner.finishRefund(x, 'failed'); break;
    case 'lostAnswer': h.partner.timeoutAfterSuccess.add('release').add('payout').add('refund'); break;
    case 'resume': m.partnerIsBack(); await m.s().jobs.resume(); break;
    case 'duplicate': await m.deliver(2); return;
  }
  await m.deliver();
};

it('[R1][R2][R3][R5][R14][AT Release] whatever happens, in any order: no kobo appears, disappears or goes out twice', { timeout: 100_000 }, async () => {
  await m.float(1_000_000_000);
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom(...ACTIONS), { minLength: 6, maxLength: 22 }), async (actions) => {
    const r = await m.directPayable();
    const seen = { payouts: atPartner('payouts').length, refunds: atPartner('refunds').length, collections: atPartner('collections').length };
    for (const a of ['pay', 'paid', ...actions] as Action[]) await act(r, a);
    m.partnerIsBack();
    await m.s().jobs.resume(); await m.drain();

    const deal = await m.deal(r.dealId);
    const mine = <T extends Row>(what: 'payouts' | 'refunds', bad: string[]) => (atPartner(what).slice(seen[what]) as unknown as T[]).filter((x) => !bad.includes(x.status));
    const total = (rows: Row[]) => sum(rows.map((x) => kobo(x.amount)));
    const paidIn = sum(atPartner('collections').slice(seen.collections).filter((c) => c.status === 'confirmed').map((c) => kobo(c.amountReceived!)));
    const transfers = await m.transfers(r.dealId);
    const out = add(total(mine('payouts', ['failed', 'returned'])), total(mine('refunds', ['failed'])));
    const kribb = sum(transfers.filter((t) => t.recipientRole === 'kribb').map((t) => t.amount));
    // Paid once at most, and only what a transfer is for.
    expect(mine('payouts', ['failed', 'returned']).length).toBeLessThanOrEqual(1);
    expect(add(out, kribb)).toBeLessThanOrEqual(paidIn);
    // Released only by both people or by an approved decision.
    if (transfers.length > 0) {
      const decided = [...h.world.decisions.values()].some((d) => d.dealId === r.dealId && d.outcome === 'release' && d.approvalStatus === 'approved');
      expect((deal.renterConfirmedAt !== null && deal.landlordConfirmedAt !== null) || decided).toBe(true);
    } else expect(mine('payouts', [])).toEqual([]);
    // What came in and hasn't gone out is still written down as owed to someone.
    const { rows } = await m.db().execute<{ n: string }>(`SELECT coalesce(sum(CASE direction WHEN 'credit' THEN amount ELSE -amount END), 0) AS n FROM money.ledger_entries
      WHERE (account ~ '^(held|refund_payable):deal:${r.dealId}$' OR account = 'payable:landlord:${r.owner.id}' OR account IN (SELECT 'suspense:payment:' || id FROM money.payments WHERE deal_id = '${r.dealId}'))`);
    const onTheWay = add(total(mine('payouts', ['failed', 'returned', 'paid'])), total(mine('refunds', ['failed', 'succeeded'])));
    expect(Number(rows[0]!.n)).toBe(subtract(add(paidIn, onTheWay), add(out, kribb)));
    await m.sound();
    // Leave nothing half done for the next deal.
    for (let i = 0; i < 4; i++) { for (const x of h.partner.refundRefs()) h.partner.finishRefund(x, 'succeeded'); await m.bankPays(); await m.s().jobs.resume(); await m.drain(); }
  }), { numRuns: 25, endOnFailure: true });
});

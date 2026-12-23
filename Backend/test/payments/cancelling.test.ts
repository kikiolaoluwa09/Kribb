import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { PostPayoutRecoveryPolicy } from '../../src/contracts/index.js';
import { schema } from '../../src/platform/db/index.js';
import { kobo, sum } from '../../src/platform/money/index.js';
import { usePayments, type PaidRoom } from '../helpers/payments.js';

const m = usePayments();
const { h, p, ok } = m;
const TOTAL = 250_000_000;
beforeEach(() => m.float()); // without it, the fee on the renter's own payment leaves too little to refund it whole
const cancel = (r: PaidRoom, who: 'renter' | 'owner') => p.post(`/v1/deals/${r.dealId}/cancellation`, { reason: 'Plans changed' }, r[who].token);
const answer = (r: PaidRoom, id: string, what: 'agree' | 'decline', token = r.owner.token) => p.post(`/v1/deals/${r.dealId}/cancellation/${id}/${what}`, {}, token);
const refunded = async (r: PaidRoom) => {
  await m.drain(); await m.bankRefunds();
  expect([await m.status(r.dealId), await m.held(r.dealId), await m.s().ledger.balance(`refund_payable:deal:${r.dealId}`), await m.listing(r.id)]).toEqual(['REFUNDED', 0, 0, 'live']);
  expect((await m.refunds(r.dealId)).filter((x) => x.status === 'succeeded').map((x) => x.amount)).toEqual([TOTAL]);
};

describe('before the move-in', () => {
  it('[T17][T20][T27][FR-13.6][R15][G-04] a landlord who backs out pays everything back at once, fee included', async () => {
    const r = await m.funded(m.directPayable());
    expect(await ok(cancel(r, 'owner'))).toMatchObject({ status: 'agreed', requested_by: 'landlord', deal_status: 'REFUND_PENDING', money_status: 'refund_processing' });
    await refunded(r);
    const pay = await ok(p.get(`/v1/payments/${(await m.payment(r.dealId)).id}`, r.renter.token));
    expect(pay.refunds).toMatchObject([{ status: 'refunded', amount: { amount: TOTAL } }]);
  });
  it('[T17][T20] a renter who asks waits for the landlord’s yes', async () => {
    const r = await m.funded(m.directPayable());
    const c = await ok(cancel(r, 'renter'));
    expect(c).toMatchObject({ status: 'pending', deal_status: 'CANCELLATION_REQUESTED', answer_by: { at: expect.any(String) } });
    expect(await m.refunds(r.dealId)).toEqual([]);
    expect((await answer(r, c.id, 'agree', r.renter.token)).code).toBe('ROLE_NOT_ALLOWED');
    await ok(answer(r, c.id, 'agree'));
    expect((await answer(r, c.id, 'agree')).code).toBe('STATE_CHANGED');
    await refunded(r);
  });
  it('[T29] a no opens a case, and the money stays until staff decide', async () => {
    const r = await m.funded(m.directPayable());
    const c = await ok(cancel(r, 'renter'));
    expect(await ok(answer(r, c.id, 'decline'))).toMatchObject({ status: 'case_opened', case_id: expect.any(String) });
    expect([h.world.cases.get(r.dealId)?.kind, await m.held(r.dealId)]).toEqual(['cancellation', TOTAL]);
    h.world.cases.delete(r.dealId);
    const staff = await h.make.staff(['case_reviewer']);
    await h.ctx.db.tx((tx) => h.ctx.transitionDeal(tx, { dealId: r.dealId, event: 'cancellation_not_upheld', actor: { type: 'staff', id: staff, roles: ['case_reviewer'], sessionId: crypto.randomUUID() }, context: { reason: 'too late' } }));
    expect(await m.status(r.dealId)).toBe('FUNDED');
    await m.s().cancellations.notUpheld(r.dealId);
    const again = await ok(cancel(r, 'renter')); // they may ask again
    expect(again.id).not.toBe(c.id);
  });
  it('[FR-12.3] no answer in 2 working days opens a case, weekends not counted, and refunds nothing', async () => {
    const r = await m.funded(m.directPayable());
    h.clock.set('2026-12-18T09:00:00Z'); // a Friday
    await ok(cancel(r, 'renter'));
    h.clock.set('2026-12-21T10:00:00Z');
    await m.s().cancellations.escalateOverdue();
    expect(h.world.cases.has(r.dealId)).toBe(false);
    h.clock.set('2026-12-23T18:00:00Z');
    await m.s().cancellations.escalateOverdue();
    await m.s().cancellations.escalateOverdue();
    expect([h.world.cases.get(r.dealId)?.kind, (await m.refunds(r.dealId)).length]).toEqual(['cancellation', 0]);
  });
  it('[T17] not before paying, and not from the move-in day on', async () => {
    const r = await m.directPayable();
    expect((await cancel(r, 'renter')).code).toBe('STATE_CHANGED');
    const due = await m.due(r);
    expect((await cancel(due, 'renter')).status).toBeGreaterThanOrEqual(400);
    expect(await m.held(r.dealId)).toBe(TOTAL);
  });
});

describe('refunding', () => {
  it('[R14][G-49] a refund that fails is tried again as a new one, three times, then a person looks', async () => {
    const r = await m.funded(m.directPayable());
    await ok(cancel(r, 'owner'));
    await m.drain();
    for (let i = 0; i < 3; i++) { for (const ref of h.partner.refundRefs()) h.partner.finishRefund(ref, 'failed'); await m.deliver(); }
    const rows = await m.refunds(r.dealId);
    expect(rows.map((x) => [x.attempt, x.status])).toEqual([[1, 'failed'], [2, 'failed'], [3, 'failed']]);
    expect(new Set(rows.map((x) => x.idempotencyKey)).size).toBe(3);
    expect([await m.status(r.dealId), await m.s().ledger.balance(`refund_payable:deal:${r.dealId}`)]).toEqual(['REFUND_PENDING', TOTAL]);
  });
  it('[R14][R18] an answer lost after the refund was made never refunds twice', async () => {
    const r = await m.funded(m.directPayable());
    await ok(cancel(r, 'owner'));
    const before = h.partner.moves.length;
    h.partner.timeoutAfterSuccess.add('refund');
    await m.drain();
    m.partnerIsBack();
    expect(m.moves(before)).toEqual(['refund']);
    await refunded(r);
  });
  it('[T32][T33][R3] a case decision refunds it, once, however often it is asked for', async () => {
    const r = await m.due(m.directPayable());
    await m.raiseCase(r);
    const d = await m.decision(r.dealId, 'refund');
    const ask = () => m.refundByCase(r.dealId, kobo(TOTAL), { caseId: d.caseId });
    expect(await ask()).toBe(await ask());
    await refunded(r);
  });
  it('[G-108] part of the money is refused: nothing says who gets the rest', async () => {
    const r = await m.due(m.directPayable());
    await m.raiseCase(r);
    await expect(m.refundByCase(r.dealId, kobo(100))).rejects.toThrow();
    await expect(m.refundByCase(r.dealId, kobo(250_000_001))).rejects.toThrow();
    expect([await m.held(r.dealId), await m.status(r.dealId)]).toEqual([TOTAL, 'DISPUTED']);
  });
});

describe('[E12] after everyone was paid', () => {
  /** What Q14 might become. The code has to work with either. */
  const policy = (refundRenterNow: boolean) => {
    const real = h.ctx.openPolicies.postPayoutRecovery;
    const plan: PostPayoutRecoveryPolicy['plan'] = async ({ refund, paidOut }) => ({
      refundRenterNow, sanctionsAfterDays: 14, sanctions: [], recoveries: paidOut.filter((x) => x.party === 'landlord').map((x) => ({ payoutId: x.payoutId, amount: refund, method: 'partner_request' as const })),
    });
    h.ctx.openPolicies.postPayoutRecovery = { ...real, plan };
    onTestFinished(() => { h.ctx.openPolicies.postPayoutRecovery = real; });
  };
  const owed = (dealId: string) => m.db().select().from(schema.commissionRecoveries).where(eq(schema.commissionRecoveries.dealId, dealId));
  const settled = async () => { await m.float(); return m.settledDeal(m.withAgentPayable()); };
  const landlordAccount = async (r: PaidRoom) => m.tokenOf((await m.payouts(r.dealId)).find((x) => x.recipientRole === 'landlord')!.payoutAccountId!);

  it('[E12][G-07] as things stand, the debt is written down, nobody’s bank is touched and the deal stays settled', async () => {
    const r = await settled();
    const before = h.partner.moves.length;
    await m.refundByCase(r.dealId, kobo(50_000_000));
    await m.drain(); await m.s().jobs.resume();
    const rows = await owed(r.dealId);
    expect(rows.map((x) => x.party).sort()).toEqual(['agent', 'kribb', 'landlord']);
    expect(sum(rows.map((x) => x.amount!))).toBe(50_000_000);
    expect([(await m.refunds(r.dealId))[0]!.status, await m.status(r.dealId), m.moves(before)]).toEqual(['awaiting_recovery', 'SETTLED', []]);
  });
  it('[E12][R2] if the renter waits: the money comes back through the partner first', async () => {
    policy(false);
    const r = await settled();
    await m.refundByCase(r.dealId, kobo(5_000_000));
    await m.drain();
    expect((await m.refunds(r.dealId))[0]!.status).toBe('awaiting_recovery');
    h.partner.creditRecipient(await landlordAccount(r), kobo(5_000_000));
    await m.s().jobs.resume(); await m.drain(); await m.bankRefunds();
    expect([(await m.refunds(r.dealId))[0]!.status, (await owed(r.dealId))[0]!.status, await m.s().ledger.balance(`recoverable:deal:${r.dealId}`)]).toEqual(['succeeded', 'recovered', 0]);
    expect(await m.status(r.dealId)).toBe('SETTLED');
    await m.sound();
  });
  it('[E12] if the renter doesn’t: paid now from Kribb’s own float, and what is owed is still collected', async () => {
    policy(true);
    const r = await settled();
    await m.refundByCase(r.dealId, kobo(5_000_000));
    await m.drain(); await m.bankRefunds();
    expect([(await m.refunds(r.dealId))[0]!.status, (await owed(r.dealId))[0]!.status]).toEqual(['succeeded', 'owed']);
    h.partner.creditRecipient(await landlordAccount(r), kobo(5_000_000));
    await m.s().jobs.resume(); await m.drain();
    expect((await owed(r.dealId))[0]!.status).toBe('recovered');
    await m.sound();
  });
  it('[E12][G-15] and it waits when the float can’t cover it, because the rest is other people’s', async () => {
    policy(true);
    const r = await settled();
    h.partner.setBalance(await m.s().ledger.mustHold());
    const before = h.partner.moves.length;
    await m.refundByCase(r.dealId, kobo(5_000_000));
    await m.drain();
    expect(m.moves(before)).not.toContain('refund');
    await m.float();
    await m.s().jobs.resume(); await m.drain(); await m.bankRefunds();
    expect((await m.refunds(r.dealId))[0]!.status).toBe('succeeded');
  });
  it('[E12][R3] a big one needs two people, and never more than was paid', async () => {
    const r = await settled();
    await m.configure('money.maker_checker_threshold_kobo', 100_000_000);
    await expect(m.refundByCase(r.dealId, kobo(200_000_000), { approvalStatus: 'not_required', approvedBy: null })).rejects.toThrow();
    await expect(m.refundByCase(r.dealId, kobo(278_800_001))).rejects.toThrow();
    expect(await m.refunds(r.dealId)).toEqual([]);
  });
});

import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { schema } from '../../src/platform/db/index.js';
import { HOURS } from '../clock.js';
import { usePayments, type PaidRoom } from '../helpers/payments.js';

const m = usePayments();
const { h, p, ok } = m;
const release = (dealId: string, trigger: Parameters<typeof h.ctx.ports.settlement.evaluateRelease>[1]) => h.ctx.db.tx((tx) => h.ctx.ports.settlement.evaluateRelease(dealId, trigger, tx));
const roles = async (dealId: string) => (await m.transfers(dealId)).map((t) => `${t.recipientRole} ${t.status}`);

describe('confirming the move-in', () => {
  it('[ERR MOVE_IN_NOT_DUE][FR-12.1] not before the day in Lagos; [T15] on the day, even if the job hasn’t run', async () => {
    const r = await m.funded(m.directPayable());
    h.clock.set('2027-01-14T22:59:00Z'); // 23:59 the day before
    expect((await m.confirm(r, 'renter')).code).toBe('MOVE_IN_NOT_DUE');
    h.clock.set('2027-01-14T23:01:00Z');
    expect(await ok(m.confirm(r, 'renter'))).toMatchObject({ status: 'AWAITING_MOVE_IN_CONFIRMATION', money_status: 'held', renter_confirmed: true, landlord_confirmed: false });
  });
  it('[FR-12.1][R12] an agent can’t confirm, and confirming twice is harmless', async () => {
    const r = await m.due(m.withAgentPayable());
    expect((await p.post(`/v1/deals/${r.dealId}/move-in/confirm`, {}, r.agent!.token)).code).toBe('ROLE_NOT_ALLOWED');
    await ok(m.confirm(r, 'renter'));
    const { renterConfirmedAt } = await m.deal(r.dealId);
    h.clock.advance(HOURS);
    await ok(m.confirm(r, 'renter'));
    expect((await m.deal(r.dealId)).renterConfirmedAt).toEqual(renterConfirmedAt);
    expect(await m.transfers(r.dealId)).toEqual([]);
  });
  it('[AT Release][R3][T18][T23] both people at once release it once, landlord first and Kribb last', async () => {
    const r = await m.due(m.withAgentPayable());
    const before = h.partner.moves.length;
    const answers = await Promise.all([m.confirm(r, 'renter'), m.confirm(r, 'owner'), m.confirm(r, 'owner')]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    await m.drain();
    expect(await roles(r.dealId)).toEqual(['landlord created', 'agent created', 'kribb created'].map((x, i) => (i === 2 ? expect.stringMatching(/^kribb/) : x) as string));
    expect(h.partner.moves.slice(before).filter((x) => x.method === 'release').map((x) => x.key.split(':').at(-1)).slice(0, 2)).toEqual(['landlord', 'agent']);
    expect(await release(r.dealId, { kind: 'confirmation' })).toBe('already_released');
    expect(await m.events('release.approved')).toHaveLength(1);
  });
  it('[E10][T16][ERR CASE_OPEN] a case stops it, whoever has confirmed', async () => {
    const r = await m.due(m.directPayable());
    await ok(m.confirm(r, 'renter'));
    await m.raiseCase(r);
    expect((await m.confirm(r, 'owner')).code).toBe('CASE_OPEN');
    expect(await release(r.dealId, { kind: 'confirmation' })).toBe('not_ready');
    expect([await m.held(r.dealId), await m.transfers(r.dealId)]).toEqual([250_000_000, []]);
  });
  it('[R3] a release and a new case can’t both win', async () => {
    const r = await m.due(m.directPayable());
    await ok(m.confirm(r, 'renter'));
    const [confirmed, raised] = await Promise.allSettled([m.confirm(r, 'owner').then((x) => { if (x.status !== 200) throw new Error(x.code); }), m.raiseCase(r)]);
    expect([confirmed.status, raised.status].sort()).toEqual(['fulfilled', 'rejected']);
    expect((await m.transfers(r.dealId)).length > 0).toBe(confirmed.status === 'fulfilled');
  });
});

describe('nobody confirms', () => {
  const day = async (n: number) => { h.clock.set(new Date(Date.parse('2027-01-15T08:00:00Z') + n * 24 * HOURS)); await m.s().due.startDue(); await m.s().due.remind(); await m.s().jobs.resume(); await m.drain(); };
  it('[AT No timer release][E9][T19][R4][FR-12.2][FR-12.3] 30 days on, no money has moved and there is a case', async () => {
    const r = await m.due(m.directPayable());
    await ok(m.confirm(r, 'renter'));
    const before = h.partner.moves.length;
    for (let n = 1; n <= 30; n++) { await day(n); if (n <= 5) await day(n); } // a job that runs twice tells nobody twice
    const late = await m.events('move_in.late', r.dealId);
    expect(late.map((e) => [e.payload.day as number, e.audience])).toEqual([1, 2, 3].map((n) => [n, [r.owner.id]]));
    expect(await m.events('move_in.escalated', r.dealId)).toHaveLength(1);
    expect(h.world.cases.get(r.dealId)?.kind).toBe('move_in_unconfirmed');
    expect([await m.status(r.dealId), await m.held(r.dealId), m.moves(before)]).toEqual(['AWAITING_MOVE_IN_CONFIRMATION', 250_000_000, []]);
  });
  it('[FR-12.3] a late confirmation closes a case nobody has written in, and releases (G-03)', async () => {
    const r = await m.due(m.directPayable());
    await ok(m.confirm(r, 'renter'));
    await day(4);
    await ok(m.confirm(r, 'owner'));
    expect(h.world.cases.has(r.dealId)).toBe(false);
    expect(await m.transfers(r.dealId)).toHaveLength(2);
  });
  it('[FR-12.3][T32] if somebody has, staff decide, and one person isn’t enough without both confirmations (G-01)', async () => {
    const r = await m.due(m.directPayable());
    await day(4);
    await ok(m.confirm(r, 'renter'));
    h.world.cases.get(r.dealId)!.touched = true;
    await ok(m.confirm(r, 'owner')); // recorded, and nothing moves
    expect(await m.transfers(r.dealId)).toEqual([]);

    const other = await m.due(m.directPayable());
    const one = await m.decision(other.dealId, 'release', { approvalStatus: 'not_required', approvedBy: null });
    expect(await release(other.dealId, { kind: 'case_decision', caseId: one.caseId, decisionId: one.id })).toBe('not_ready');
    const two = await m.decision(other.dealId, 'release', { caseId: one.caseId });
    expect(await release(other.dealId, { kind: 'case_decision', caseId: one.caseId, decisionId: two.id })).toBe('released');
    expect(await m.status(other.dealId)).toBe('RELEASE_APPROVED');
  });
  it('[T21][R3] a decision releases a disputed deal', async () => {
    const r = await m.due(m.directPayable());
    await m.raiseCase(r);
    const d = await m.decision(r.dealId, 'release');
    expect(await release(r.dealId, { kind: 'case_decision', caseId: d.caseId, decisionId: d.id })).toBe('released');
  });
  it('if cases are down the deal stays put and the job tries again', async () => {
    const r = await m.due(m.directPayable());
    h.world.caseFails = true;
    await day(4);
    h.world.caseFails = false;
    await day(5);
    expect(h.world.cases.get(r.dealId)?.kind).toBe('move_in_unconfirmed');
  });
});

describe('paying out', () => {
  const landlordPayouts = async (dealId: string) => (await m.payouts(dealId)).filter((x) => x.recipientRole === 'landlord');
  const failed = async (r: PaidRoom, reason: 'account_closed' | 'bank_unavailable' | 'name_mismatch' = 'name_mismatch') => {
    await m.drain();
    for (const x of await m.payouts(r.dealId)) if (x.status === 'processing') h.partner.finishPayout(x.partnerRef!, x.recipientRole === 'landlord' ? 'failed' : 'paid', reason);
    await m.deliver();
    return (await landlordPayouts(r.dealId))[0]!;
  };
  it('[R14][FR-13.2] an answer lost after a transfer or payout never sends it twice', async () => {
    const r = await m.released(m.withAgentPayable());
    const before = h.partner.moves.length;
    h.partner.timeoutAfterSuccess.add('release').add('payout');
    for (let i = 0; i < 4; i++) { await m.drain().catch(() => undefined); }
    m.partnerIsBack();
    await m.s().jobs.resume();
    await m.drain();
    expect(m.moves(before).filter((x) => x === 'payout')).toHaveLength(2);
    expect(new Set(h.partner.moves.slice(before).map((x) => x.key)).size).toBe(h.partner.moves.length - before);
    await m.bankPays();
    expect(await m.status(r.dealId)).toBe('SETTLED');
  });
  it('[E22] with the partner down for a day the deal waits, then goes on by itself', async () => {
    const r = await m.released(m.directPayable());
    h.partner.unavailable.add('release');
    await expect(m.drain({ tries: 1 })).rejects.toThrow();
    await m.skip();
    expect(await m.status(r.dealId)).toBe('RELEASE_APPROVED');
    h.clock.advance(24 * HOURS);
    m.partnerIsBack();
    await m.s().jobs.resume();
    await m.drain();
    await m.bankPays();
    expect(await m.status(r.dealId)).toBe('SETTLED');
  });
  it('[G-15][FR-13.3] Kribb’s own share waits when partner fees would come out of other people’s money', async () => {
    h.partner.setBalance((await m.s().ledger.mustHold()));
    const r = await m.released(m.directPayable());
    await m.drain();
    expect(await roles(r.dealId)).toEqual(['landlord created', 'kribb pending']);
    await m.bankPays();
    expect(await m.status(r.dealId)).toBe('SETTLED'); // it doesn't hold anyone else up
    await m.float();
    await m.s().jobs.resume();
    await m.drain();
    expect(await roles(r.dealId)).toEqual(['landlord created', 'kribb created']);
    await m.sound();
  });
  it('[E11][T25][T26][FR-13.4][R17] a failed payout goes to a new account after its 48 hours, once', async () => {
    await m.float();
    const r = await m.released(m.withAgentPayable());
    const first = await failed(r);
    expect(await m.status(r.dealId)).toBe('PAYOUT_FAILED');
    expect(await ok(p.get(`/v1/payouts/${first.id}`, r.owner.token))).toMatchObject({ status: 'payout_failed', failure_reason: 'name_mismatch', action: 'fix_payout_account' });
    await m.s().jobs.resume(); await m.drain();
    expect(await landlordPayouts(r.dealId)).toHaveLength(1); // the same bad account isn't tried again

    const old = first.payoutAccountId!;
    const added = await m.account(r.owner.id, 'security_wait');
    await m.db().update(schema.payoutAccounts).set({ activeFrom: new Date(h.clock.now().getTime() + 48 * HOURS) }).where(eq(schema.payoutAccounts.id, added));
    h.clock.advance(47 * HOURS); await m.s().jobs.resume(); await m.drain();
    expect(await landlordPayouts(r.dealId)).toHaveLength(1);
    h.clock.advance(2 * HOURS); await m.s().accounts.activateAll(); await m.s().jobs.resume(); await m.drain();
    const second = (await landlordPayouts(r.dealId))[1]!;
    expect(second).toMatchObject({ attempt: 2, transferId: first.transferId, status: 'processing', payoutAccountId: added });
    expect(h.partner.recipientBalance(await m.tokenOf(old))).toBe(0);
    await m.bankPays();
    expect([await m.status(r.dealId), await m.s().ledger.balance(`payable:landlord:${r.owner.id}`)]).toEqual(['SETTLED', 0]);
    await m.sound();
  });
  it('[FR-13.4] when only the bank was down, the same account is tried again', async () => {
    const r = await m.released(m.directPayable());
    await failed(r, 'bank_unavailable');
    await m.s().jobs.resume(); await m.drain();
    await m.bankPays();
    expect([(await landlordPayouts(r.dealId)).map((x) => x.status), await m.status(r.dealId)]).toEqual([['failed', 'paid'], 'SETTLED']);
  });
  it('[G-27][FR-13.2] with no account the money waits, and goes when one is active', async () => {
    const r = await m.due(m.withAgentPayable());
    await m.db().update(schema.payoutAccounts).set({ status: 'replaced' }).where(eq(schema.payoutAccounts.userId, r.agent!.id));
    await ok(m.confirm(r, 'renter')); await ok(m.confirm(r, 'owner'));
    await m.drain();
    const waiting = (await m.payouts(r.dealId)).find((x) => x.recipientRole === 'agent')!;
    expect(await ok(p.get(`/v1/payouts/${waiting.id}`, r.agent!.token))).toMatchObject({ status: 'waiting_for_account', action: 'add_payout_account' });
    await m.bankPays();
    expect(await m.status(r.dealId)).toBe('SETTLEMENT_PROCESSING');
    await m.account(r.agent!.id);
    await m.s().jobs.resume(); await m.drain(); await m.bankPays();
    expect(await m.status(r.dealId)).toBe('SETTLED');
  });
  it('[AT Payout account change][R17] an account that changes between the transfer and the payout doesn’t change this payout', async () => {
    const r = await m.released(m.directPayable());
    await m.s().transfers.run(r.dealId); // sent; the payout is only queued
    const [queued] = await landlordPayouts(r.dealId);
    await m.db().update(schema.payoutAccounts).set({ status: 'replaced' }).where(eq(schema.payoutAccounts.id, queued!.payoutAccountId!));
    await m.account(r.owner.id);
    await m.drain();
    expect((await landlordPayouts(r.dealId))[0]).toMatchObject({ status: 'processing', payoutAccountId: queued!.payoutAccountId });
  });
  it('[R17] but one its owner has stopped is never paid: the money moves to the next account', async () => {
    const r = await m.released(m.directPayable());
    await m.s().transfers.run(r.dealId);
    const [queued] = await landlordPayouts(r.dealId);
    await m.db().update(schema.payoutAccounts).set({ status: 'stopped' }).where(eq(schema.payoutAccounts.id, queued!.payoutAccountId!));
    await m.drain();
    expect((await landlordPayouts(r.dealId))[0]!.status).toBe('queued');
    const safe = await m.account(r.owner.id);
    await m.s().jobs.resume(); await m.drain();
    expect((await landlordPayouts(r.dealId))[0]).toMatchObject({ status: 'processing', payoutAccountId: safe });
    expect(h.partner.recipientBalance(await m.tokenOf(queued!.payoutAccountId!))).toBe(0);
  });
  it('[R5] money the bank sends back after paying is owed again, and paid again', async () => {
    const r = await m.settledDeal(m.directPayable());
    const [paid] = await landlordPayouts(r.dealId);
    h.partner.finishPayout(paid!.partnerRef!, 'returned', 'account_closed');
    await m.deliver();
    expect(await m.s().ledger.balance(`payable:landlord:${r.owner.id}`)).toBe(paid!.amount);
    await m.db().update(schema.payoutAccounts).set({ status: 'replaced' }).where(and(eq(schema.payoutAccounts.userId, r.owner.id), eq(schema.payoutAccounts.status, 'active')));
    await m.account(r.owner.id);
    await m.s().jobs.resume(); await m.drain(); await m.bankPays();
    expect([await m.s().ledger.balance(`payable:landlord:${r.owner.id}`), await m.status(r.dealId)]).toEqual([0, 'SETTLED']);
  });
  it('a lost payout webhook is found by asking', async () => {
    const r = await m.released(m.directPayable());
    await m.drain();
    for (const ref of h.partner.payoutRefs()) h.partner.finishPayout(ref, 'paid');
    h.partner.takeDeliveries();
    await m.s().jobs.resume();
    expect(await m.status(r.dealId)).toBe('SETTLED');
  });
  it('[FR-13.5][R5] each side sees its own payout, receipt and nothing of the other’s', async () => {
    const r = await m.settledDeal(m.withAgentPayable());
    const [mine, theirs] = await m.payouts(r.dealId);
    const view = await ok(p.get(`/v1/payouts/${mine!.id}`, r.owner.token));
    expect(view).toMatchObject({ status: 'paid', amount: { amount: 246_400_000 } });
    expect((await p.get(`/v1/payouts/${theirs!.id}`, r.owner.token)).code).toBe('NOT_FOUND');
    const receipt = await ok(p.get(`/v1/receipts/${view.receipt_id}`, r.owner.token));
    expect((receipt.lines as { code: string; amount: { amount: number } }[]).map((l) => [l.code, l.amount.amount])).toEqual(expect.arrayContaining([['annual_rent', 240_000_000], ['caution_deposit', 10_000_000], ['landlord_fee', -3_600_000]]));
    expect((await p.get(`/v1/receipts/${view.receipt_id}`, r.renter.token)).code).toBe('NOT_FOUND');
  });
});

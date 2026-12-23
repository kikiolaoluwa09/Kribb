import { describe, expect, it } from 'vitest';
import { DAYS } from '../clock.js';
import { useCases, type Dispute } from '../helpers/cases.js';

const c = useCases();
const { h, p, ok } = c;
const refunded = () => c.decided(c.ready(c.disputed()), 'refund');
const released = () => c.decided(c.ready(c.disputed()), 'release');
/** Given to someone who had no part in the first decision. */
const handed = async (d: Dispute) => { const [kemi, lead] = [await c.reviewer(), await c.leader()]; await ok(p.post(`/v1/ops/cases/${d.id}/assign`, { staff_id: kemi.id }, lead.token)); return { ...d, ngozi: kemi, lead }; };
const alerts = async () => (await h.ctx.telemetry.financeAlerts.get()).values.find((v) => v.labels.reason === 'review_reversed_refund')?.value ?? 0;

describe('asking for a review', () => {
  it('[FR-14.5] each side can ask once, and both go into the same review', async () => {
    const d = await refunded();
    expect((await c.page(d.id, d.r.owner)).review_until).not.toBeNull();
    expect(await ok(c.review(d.id, d.r.owner))).toMatchObject({ status: 'review_requested' });
    expect((await c.review(d.id, d.r.owner)).code).toBe('STATE_CHANGED');
    expect((await c.page(d.id, d.r.owner)).review_until).toBeNull();
    await ok(c.review(d.id, d.r.renter, 'I agree with the decision.'));
    expect(((await c.desk(d.id, d.ngozi)).parties as { review_reason: string | null }[]).filter((x) => x.review_reason)).toHaveLength(2);
  });
  it('[FR-14.5][ERR REVIEW_WINDOW_CLOSED] not after 7 days, whether or not the job has closed it', async () => {
    const d = await refunded();
    h.clock.advance(7 * DAYS - 1);
    await c.jobs();
    expect((await c.row(d.id)).status).toBe('decided');
    h.clock.advance(1);
    for (const run of [async () => undefined, c.jobs]) {
      await run();
      const late = await c.review(d.id, d.r.owner);
      expect([late.status, late.code]).toEqual([422, 'REVIEW_WINDOW_CLOSED']);
    }
    expect(await c.row(d.id)).toMatchObject({ status: 'closed', closeReason: 'review_window_passed' });
  });
  it('[FR-14.5][ERR STATE_CHANGED] and not before there is a decision', async () => {
    const d = await c.ready(c.disputed());
    await ok(c.decide(d, 'release')); // waiting for its second person
    expect((await c.review(d.id, d.r.renter)).code).toBe('STATE_CHANGED');
  });
  it('[FR-14.5] the decision stands meanwhile, and the review has 5 working days', async () => {
    const d = await refunded();
    await ok(c.review(d.id, d.r.owner));
    expect((await c.row(d.id)).decideBy!.getTime() - h.clock.now().getTime()).toBe(7 * DAYS); // 5 working days and a weekend
    await c.drain(); await c.bankRefunds();
    expect(await c.status(d.r.dealId)).toBe('REFUNDED');
  });
});

describe('handling a review', () => {
  it('[AT Separate reviewer][FR-14.5][R16][ERR ROLE_NOT_ALLOWED] Ngozi can’t decide the review of her own decision, and neither can who approved it', async () => {
    const d = await released();
    await ok(c.review(d.id, d.r.renter));
    expect((await c.row(d.id)).assigneeId).toBeNull();
    const boss = await c.leader();
    expect(await c.desk(d.id, d.ngozi)).toMatchObject({ can_decide: false, cannot_decide_because: 'you_decided' });
    expect(await c.desk(d.id, d.lead)).toMatchObject({ can_decide: false, cannot_decide_because: 'you_approved' });
    for (const who of [d.ngozi, d.lead]) {
      expect((await c.decide(d, 'refund', who)).code).toBe('ROLE_NOT_ALLOWED');
      expect((await p.post(`/v1/ops/cases/${d.id}/assign`, { staff_id: who.id }, boss.token)).code).toBe('VALIDATION_FAILED');
    }
    expect(await c.desk(d.id, boss)).toMatchObject({ can_decide: true });
  });
  it('[FR-14.5] nor approve what the reviewer decides', async () => {
    const d = await c.ready(c.disputed());
    const first = await ok(c.decide(d, 'release', d.lead));
    const boss = await c.leader();
    await ok(c.approve(first.id, boss));
    await ok(c.review(d.id, d.r.renter));
    const x = await handed(d);
    await c.during('money.maker_checker_threshold_kobo', 100);
    const again = await ok(c.decide(x, 'refund'));
    expect(again).toMatchObject({ stage: 'review', approval: 'pending' });
    for (const who of [d.lead, boss]) expect((await c.approve(again.id, who)).code).toBe('ROLE_NOT_ALLOWED');
  });
  it('[FR-14.5] agreeing with the first decision moves nothing and closes the case', async () => {
    const d = await refunded();
    await c.drain(); await c.bankRefunds();
    await ok(c.review(d.id, d.r.owner));
    const [x, before] = [await handed(d), c.moves().length];
    expect(await ok(c.decide(x, 'refund'))).toMatchObject({ stage: 'review', approval: 'not_required', case: { status: 'closed' } });
    await c.drain();
    expect(c.moves(before)).toEqual([]);
    expect(await c.page(d.id, d.r.owner)).toMatchObject({ decision: { outcome: 'refund' }, review: { outcome: 'refund' } });
    expect((await c.events('case.decided', d.id)).map((e) => (e.payload as { stage: string }).stage)).toEqual(['decision', 'review']);
  });
  it('[E12][FR-14.5] a release turned into a refund after the payout goes to settlement, and nobody is promised a date', async () => {
    const d = await released();
    await c.drain(); await c.bankPays();
    expect(await c.status(d.r.dealId)).toBe('SETTLED');
    await ok(c.review(d.id, d.r.renter));
    await ok(c.decide(await handed(d), 'refund'));
    const [refund] = await c.refunds(d.r.dealId);
    expect([await c.status(d.r.dealId), refund!.amount, (await c.refunds(d.r.dealId)).length]).toEqual(['SETTLED', 250_000_000, 1]);
    const page = JSON.stringify(await c.page(d.id, d.r.renter));
    expect(page).not.toMatch(/refund_(by|at|date)|expected/);
    await c.sound();
  });
  it('[FR-14.5] a refund turned into a release moves no money and gives finance a task', async () => {
    const d = await refunded();
    await c.drain(); await c.bankRefunds();
    await ok(c.review(d.id, d.r.owner));
    const [x, before, had] = [await handed(d), c.moves().length, await alerts()];
    const made = await ok(c.decide(x, 'release'));
    if (made.approval === 'pending') await ok(c.approve(made.id, x.lead));
    await c.drain();
    expect([c.moves(before), await c.status(d.r.dealId), await alerts()]).toEqual([[], 'REFUNDED', had + 1]);
    expect((await c.audits(d.id)).map((a) => a.action)).toContain('case.finance_task_opened');
    expect((await c.row(d.id)).status).toBe('closed');
  });
  it('[FR-14.5] while the money is on hold the review has the last word', async () => {
    await c.during('case.decision_hold_days', 7);
    const [same, other] = [await refunded(), await refunded()];
    for (const d of [same, other]) await ok(c.review(d.id, d.r.owner));
    await ok(c.decide(await handed(same), 'refund'));
    const x = await handed(other);
    await ok(c.approve((await ok(c.decide(x, 'release'))).id, x.lead));
    await c.drain(); await c.bankRefunds(); await c.bankPays();
    expect([await c.status(same.r.dealId), await c.status(other.r.dealId)]).toEqual(['REFUNDED', 'SETTLED']);
    expect((await c.refunds(other.r.dealId))).toEqual([]);
    await c.sound();
  });
  it('[FR-14.5][T29][ERR STATE_CHANGED] can’t yet refund a cancellation that was refused, because the deal is funded again (G-115)', async () => {
    const r = await c.funded(c.directPayable());
    const asked = await ok(p.post(`/v1/deals/${r.dealId}/cancellation`, { reason: 'Changed my mind' }, r.renter.token));
    await ok(p.post(`/v1/deals/${r.dealId}/cancellation/${asked.id}/decline`, {}, r.owner.token));
    const d = await c.decided(c.ready(c.staffed(r, (await c.onDeal(r.dealId))[0]!.id)), 'not_upheld');
    await ok(c.review(d.id, r.renter));
    const x = await handed(d);
    expect((await c.decide(x, 'refund')).code).toBe('STATE_CHANGED');
    expect([await c.status(r.dealId), await c.held(r.dealId), (await c.row(d.id)).status, (await c.decisions(d.id)).length]).toEqual(['FUNDED', 250_000_000, 'review_requested', 1]);
    await ok(c.decide(x, 'not_upheld'));
    expect((await c.row(d.id)).status).toBe('closed');
  });
});
